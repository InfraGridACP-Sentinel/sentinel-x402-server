# Sentinel x402 Server

x402-protected reputation API for AI agents.

**Live endpoint:** `https://sentineltrust.xyz/v1/reputation?agent=Luna`

## Setup
```bash
npm install
cp .env.example .env
# Add your wallet private key and CDP API keys
npx tsx x402-server.ts
```

## Issue

AgentCash discovers the endpoint and parses the 402 response correctly, but doesn't complete the payment flow. The 402 response includes a `payment-required` header (base64-encoded, v2 format) and JSON body.

We're using `x402-express` v1 with `@coinbase/x402` CDP facilitator, plus a response interceptor that patches v1→v2 format and adds the `payment-required` header.
