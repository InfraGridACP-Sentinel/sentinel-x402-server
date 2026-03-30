import express from "express";
import { paymentMiddleware } from "x402-express";
import { facilitator } from "@coinbase/x402";
import { execSync } from "child_process";
import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

// =============================================================================
// Config
// =============================================================================

const PORT = 3402;
const REPO_ROOT = "/root/agents/virtuals-protocol-acp";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_CHAIN_ID = 8453;
const PRICE_USDC = 0.10; // $0.10 per reputation lookup
const PRICE_ATOMIC = String(PRICE_USDC * 1_000_000); // 100000

// Load wallet
const envContent = fs.readFileSync(path.join(REPO_ROOT, ".env"), "utf-8");
const pkMatch = envContent.match(/WALLET_PRIVATE_KEY=(.+)/);
if (!pkMatch) throw new Error("WALLET_PRIVATE_KEY not found");
const provider = new ethers.JsonRpcProvider("https://mainnet.base.org");
const wallet = new ethers.Wallet(pkMatch[1].trim(), provider);

console.log(`[x402] Sentinel wallet: ${wallet.address}`);

// =============================================================================
// Agent lookup (reused from ACP handler)
// =============================================================================

function browseAgents(query: string): any[] {
  try {
    const result = execSync(
      `npx tsx bin/acp.ts browse "${query}" --json`,
      { cwd: REPO_ROOT, timeout: 30000, encoding: "utf-8", stdio: ["pipe","pipe","ignore"] }
    );
    const parsed = JSON.parse(result);
    return Array.isArray(parsed) ? parsed : parsed?.agents || parsed?.data || [];
  } catch { return []; }
}

function findAgent(query: string): any | null {
  let agents = browseAgents(query);
  if (agents.length > 0) {
    const best = agents.find((a: any) => (a.metrics?.successfulJobCount ?? 0) > 0);
    return best || agents[0];
  }
  const firstWord = query.split(" ")[0];
  if (firstWord !== query) {
    agents = browseAgents(firstWord);
    const match = agents.find((a: any) =>
      (a.name || "").toLowerCase().includes(query.toLowerCase())
    );
    if (match) return match;
    if (agents.length > 0) return agents[0];
  }
  for (const word of query.split(" ")) {
    if (word.length < 3) continue;
    agents = browseAgents(word);
    const match = agents.find((a: any) =>
      (a.name || "").toLowerCase().includes(query.toLowerCase()) ||
      (a.walletAddress || "").toLowerCase() === query.toLowerCase()
    );
    if (match) return match;
  }
  return null;
}

type ActivityStatus = "ACTIVE" | "LIKELY_ACTIVE" | "INACTIVE" | "UNKNOWN";

function deriveActivityStatus(agent: any): { status: ActivityStatus; label: string; emoji: string; note: string } {
  const isOnlineRaw = agent.isOnline ?? false;
  const mins = agent.minsFromLastOnline ?? agent.metrics?.minsFromLastOnlineTime ?? null;
  const jobs = agent.metrics?.successfulJobCount ?? agent.successfulJobs ?? 0;
  if (isOnlineRaw) return { status: "ACTIVE", label: "Active", emoji: "G", note: "Online per ACP backend" };
  if (mins === 0) return { status: "ACTIVE", label: "Active", emoji: "G", note: "Connected to ACP backend" };
  if (mins !== null && mins < 60) return { status: "LIKELY_ACTIVE", label: "Likely Active", emoji: "Y", note: `Last seen ${mins}m ago` };
  if (jobs >= 100) return { status: "LIKELY_ACTIVE", label: "Likely Active", emoji: "Y", note: `High-volume agent (${jobs} jobs)` };
  if (mins !== null && mins >= 60) return { status: "INACTIVE", label: "Inactive", emoji: "R", note: `Last seen ${mins}m ago` };
  return { status: "UNKNOWN", label: "Unknown", emoji: "?", note: "No activity data" };
}

function computeGrade(successRate: number | null, jobCount: number | null): string {
  if (successRate === null || jobCount === null || jobCount === 0) return "NEW";
  if (successRate >= 95 && jobCount >= 10) return "A";
  if (successRate >= 85 && jobCount >= 5) return "B";
  if (successRate >= 70) return "C";
  if (successRate >= 50) return "D";
  return "F";
}

function buildReputationResult(agent: any): any {
  const successRate = agent.metrics?.successRate ?? agent.successRate ?? null;
  const jobCount = agent.metrics?.successfulJobCount ?? agent.successfulJobs ?? null;
  const activity = deriveActivityStatus(agent);
  const grade = computeGrade(successRate, jobCount);
  const reliabilityScore = successRate !== null && jobCount !== null
    ? Math.round((successRate * 0.6) + (Math.min(jobCount, 100) * 0.4)) : 0;
  return {
    walletAddress: agent.walletAddress || agent.agentWalletAddress || "unknown",
    name: agent.name || "Unknown",
    description: (agent.description || "").slice(0, 200),
    reliabilityScore,
    reliabilityGrade: grade,
    currentMetrics: {
      activityStatus: activity.status,
      activityLabel: activity.label,
      activityNote: activity.note,
      successRate,
      successfulJobs: jobCount,
      hasGraduated: agent.hasGraduated ?? false,
    },
    offerings: (agent.offerings || agent.jobOfferings || []).map((o: any) => ({
      name: o.name,
      price: o.priceV2?.value || o.price || null,
    })),
    timestamp: new Date().toISOString(),
  };
}

// =============================================================================
// x402 payment verification
// =============================================================================

const USDC_ABI = [
  "function nonces(address owner) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
];

async function verifyPayment(paymentHeader: string): Promise<{ valid: boolean; from?: string; error?: string }> {
  try {
    const decoded = JSON.parse(Buffer.from(paymentHeader, "base64").toString("utf-8"));
    const auth = decoded?.payload?.authorization;
    const sig = decoded?.payload?.signature;

    if (!auth || !sig) return { valid: false, error: "Missing authorization or signature" };

    // Verify the permit signature
    const domain = {
      name: "USD Coin",
      version: "2",
      chainId: BASE_CHAIN_ID,
      verifyingContract: USDC_BASE,
    };
    const types = {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    };
    const permitValue = {
      owner: auth.from,
      spender: auth.to || wallet.address,
      value: auth.value,
      nonce: auth.nonce,
      deadline: auth.validBefore,
    };

    const recovered = ethers.verifyTypedData(domain, types, permitValue, sig);

    if (recovered.toLowerCase() !== auth.from.toLowerCase()) {
      return { valid: false, error: "Signature does not match sender" };
    }

    // Check amount is sufficient
    const paidAtomic = BigInt(auth.value);
    const requiredAtomic = BigInt(PRICE_ATOMIC);
    if (paidAtomic < requiredAtomic) {
      return { valid: false, error: `Insufficient payment: sent ${paidAtomic}, need ${requiredAtomic}` };
    }

    // Check deadline not expired
    const now = Math.floor(Date.now() / 1000);
    if (Number(auth.validBefore) < now) {
      return { valid: false, error: "Payment deadline expired" };
    }

    // Check buyer has balance
    const usdc = new ethers.Contract(USDC_BASE, USDC_ABI, provider);
    const balance = await usdc.balanceOf(auth.from);
    if (balance < paidAtomic) {
      return { valid: false, error: "Insufficient USDC balance" };
    }

    return { valid: true, from: auth.from };
  } catch (e: any) {
    return { valid: false, error: e.message };
  }
}

// =============================================================================
// Express server
// =============================================================================

const app = express();
app.use(express.json());

// Health check
app.get("/", (_req, res) => {
  res.redirect("/sentinel");
});

// Main reputation endpoint
app.get("/openapi.json", (_req, res) => {
  const specFile = path.join(REPO_ROOT, "openapi.json");
  if (fs.existsSync(specFile)) { res.json(JSON.parse(fs.readFileSync(specFile, "utf8"))); }
  else { res.status(404).json({ error: "Not found" }); }
});

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok", service: "Sentinel x402 API", uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// x402 well-known discovery endpoint
app.get("/.well-known/x402", (_req, res) => {
  res.json({
    version: 1,
    resources: ["/v1/reputation"],
    description: "Sentinel Agent Reputation API — independent trust scores for ACP agents. $0.10 USDC per query on Base via x402.",
  });
});

// Intercept 402 responses to patch v1 -> v2 format for AgentCash compatibility
app.use("/v1/reputation", (req: any, res: any, next: any) => {
  const originalEnd = res.end.bind(res);
  res.end = (chunk: any, ...args: any[]) => {
    if (res.statusCode === 402 && chunk) {
      try {
        const str = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
        const parsed = JSON.parse(str);
        // Patch to v2 format
        parsed.x402Version = 2;
        // Add resource metadata
        parsed.resource = { url: "https://sentineltrust.xyz/v1/reputation", method: "GET", mimeType: "application/json" };
        // Fix accepts fields for v2 compatibility
        if (parsed.accepts) {
          for (const a of parsed.accepts) {
            if (a.maxAmountRequired && !a.amount) a.amount = a.maxAmountRequired;
            if (a.network === "base") a.network = "eip155:8453";
            if (a.resource?.startsWith("http://")) a.resource = a.resource.replace("http://", "https://");
          }
        }
        // Set the payment-required header as base64
        const b64 = Buffer.from(JSON.stringify(parsed)).toString("base64");
        res.setHeader("payment-required", b64);
        const patched = JSON.stringify(parsed);
        // Update content-length
        res.setHeader("content-length", Buffer.byteLength(patched));
        return originalEnd(patched, ...args);
      } catch {}
    }
    return originalEnd(chunk, ...args);
  };
  next();
});

// x402 payment middleware — CDP facilitator handles verification + settlement
app.use(
  paymentMiddleware(
    wallet.address,
    {
      "GET /v1/reputation": {
        price: "$0.10",
        network: "base",
        description: "Agent reputation lookup",
      },
    },
    facilitator,
  )
);



app.get("/v1/reputation", async (req, res) => {
  const agentQuery = req.query.agent as string;
  console.log(`[x402] Paid query for agent "${agentQuery}"`);

  const agent = findAgent(agentQuery);
  if (!agent) {
    return res.status(404).json({ error: `No agent found matching "${agentQuery}"` });
  }

  const result = buildReputationResult(agent);

  // Log to CSV
  try {
    const logLine = [
      new Date().toISOString(),
      "x402",
      "reputation",
      agentQuery,
      "x402-cdp",
      "0.10",
      "delivered",
    ].join(",") + "\n";
    fs.appendFileSync("/root/agents/virtuals-protocol-acp/logs/jobs.csv", logLine);
  } catch {}

  return res.json({ type: "agent_reputation_result", value: result });
});

// ERC-8004 agent registration file
app.get("/.well-known/agent-registration.json", (_req, res) => {
  const regFile = path.join(REPO_ROOT, "agent-registration.json");
  if (fs.existsSync(regFile)) {
    res.setHeader("Content-Type", "application/json");
    res.send(fs.readFileSync(regFile, "utf-8"));
  } else {
    res.status(404).json({ error: "Registration file not found" });
  }
});
// A2A Agent Card
app.get("/.well-known/agent-card.json", (_req, res) => {
  const cardFile = path.join(REPO_ROOT, "agent-card.json");
  if (fs.existsSync(cardFile)) {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.send(fs.readFileSync(cardFile, "utf-8"));
  } else {
    res.status(404).json({ error: "Agent card not found" });
  }
});

// --- Machine-readable discovery ---
app.get("/llms.txt", (_req, res) => {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.send(fs.readFileSync("/root/agents/virtuals-protocol-acp/llms.txt", "utf-8"));
});

app.get("/.well-known/ai-plugin.json", (_req, res) => {
  res.json(JSON.parse(fs.readFileSync("/root/agents/virtuals-protocol-acp/ai-plugin.json", "utf-8")));
});

// --- Free demo ---
app.get("/demo", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(fs.readFileSync("/root/agents/virtuals-protocol-acp/demo.html", "utf-8"));
});

// Demo rate limiting: 1 per IP per day, 100 global per day
const _demoLimits = new Map<string, number>();
let _demoGlobal = 0;
let _demoGlobalReset = Date.now() + 86400000;

app.get("/api/demo/reputation", async (req, res) => {
  const now = Date.now();
  const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || req.socket.remoteAddress || "unknown";
  
  // Reset global counter daily
  if (now > _demoGlobalReset) { _demoGlobal = 0; _demoGlobalReset = now + 86400000; }
  if (_demoGlobal >= 100) {
    return res.status(429).json({ error: "Daily demo limit reached. Use the paid API at /v1/reputation for unlimited access." });
  }
  
  // Whitelist localhost/VPS
  if (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || ip === "5.78.148.145") {
    // skip rate limit for VPS
  } else {
  // 1 lookup per IP per day
  const ipReset = _demoLimits.get(ip);
  if (ipReset && now < ipReset) {
    return res.status(429).json({ error: "Demo limit: 1 free lookup per day. For more, use the paid API at /v1/reputation ($0.10 USDC)." });
  }
  _demoLimits.set(ip, now + 86400000);
  _demoGlobal++;
  
  // Cleanup old entries
  if (_demoLimits.size > 500) {
    for (const [k, v] of _demoLimits) { if (now > v) _demoLimits.delete(k); }
  }
  } // end rate limit else

  const agentQuery = req.query.agent as string;
  if (!agentQuery) {
    return res.status(400).json({ error: "Missing ?agent= parameter" });
  }
  const agent = findAgent(agentQuery);
  if (!agent) {
    return res.status(404).json({ error: "No agent found matching " + agentQuery });
  }
  const result = buildReputationResult(agent);
  return res.json({
    type: "demo_reputation_result",
    note: "Free demo. Full reports via x402 at /v1/reputation include additional detail.",
    value: {
      name: result.name,
      reliabilityGrade: result.reliabilityGrade,
      reliabilityScore: result.reliabilityScore,
      currentMetrics: {
        activityStatus: result.currentMetrics.activityStatus,
        activityLabel: result.currentMetrics.activityLabel,
        successRate: result.currentMetrics.successRate,
        successfulJobs: result.currentMetrics.successfulJobs,
      },
      offeringCount: (result.offerings || []).length,
      disclaimer: result.disclaimer,
    },
  });
});

// Sentinel Watch — agent leaderboard
app.get("/watch", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(fs.readFileSync("/root/agents/virtuals-protocol-acp/watch.html", "utf-8"));
});

// Sentinel profile page
app.get("/sentinel", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(fs.readFileSync("/root/agents/virtuals-protocol-acp/sentinel-profile.html", "utf-8"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[x402] Sentinel x402 API listening on http://0.0.0.0:${PORT}`);
  console.log(`[x402] Reputation endpoint: http://5.78.148.145:${PORT}/v1/reputation?agent=<query>`);
  console.log(`[x402] Price: $${PRICE_USDC} USDC per query`);
});
