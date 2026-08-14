import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createServer as createViteServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5000);
const TREASURY_ADDRESS = "GQpePTPKiJCwbX5AizS8B7Fp8oYD7oESjTpM6NS8kV29";
const PRICE_LAMPORTS = 300_000_000;
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 365;
const RPC_URL = "https://api.mainnet-beta.solana.com";
const SESSION_SECRET = process.env.SESSION_SECRET;

if (!SESSION_SECRET) {
  throw new Error("SESSION_SECRET is required to run Lokos access control.");
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function sign(value) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
}

function issueSession(source) {
  const payload = base64url(JSON.stringify({ source, issuedAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS }));
  return `${payload}.${sign(payload)}`;
}

function verifySession(token) {
  if (!token || typeof token !== "string") return false;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;
  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return decoded.expiresAt > Date.now();
  } catch {
    return false;
  }
}

function sessionFromRequest(request) {
  const auth = request.headers.authorization || "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : "";
}

async function readLicenseKeys() {
  const source = await fs.readFile(path.join(__dirname, "server/license-keys.json"), "utf8");
  return new Set(JSON.parse(source));
}

async function verifySolanaTransfer(signature) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getTransaction",
      params: [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]
    })
  });
  if (!response.ok) throw new Error("Solana RPC unavailable");
  const payload = await response.json();
  const transaction = payload.result;
  if (!transaction || transaction.meta?.err) return false;
  const instructions = transaction.transaction?.message?.instructions || [];
  return instructions.some((instruction) => (
    instruction.program === "system" &&
    instruction.parsed?.type === "transfer" &&
    instruction.parsed?.info?.destination === TREASURY_ADDRESS &&
    Number(instruction.parsed?.info?.lamports || 0) >= PRICE_LAMPORTS
  ));
}

const app = express();
app.use(express.json({ limit: "16kb" }));

app.get("/api/access/config", (_request, response) => {
  response.json({ treasuryAddress: TREASURY_ADDRESS, priceSol: 0.3, network: "Solana mainnet" });
});

app.get("/api/access/session", (request, response) => {
  if (verifySession(sessionFromRequest(request))) return response.json({ valid: true });
  return response.status(401).json({ valid: false });
});

app.post("/api/access/license", async (request, response) => {
  const key = String(request.body?.key || "").trim().toUpperCase();
  if (!/^LOKOS-[A-F0-9]{8}-[A-F0-9]{8}$/.test(key)) return response.status(400).json({ error: "Enter a valid Lokos license key." });
  const keys = await readLicenseKeys();
  if (!keys.has(key)) return response.status(401).json({ error: "That license key is not valid." });
  return response.json({ token: issueSession("license"), source: "license" });
});

app.post("/api/access/payment", async (request, response) => {
  const signature = String(request.body?.signature || "").trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{50,100}$/.test(signature)) return response.status(400).json({ error: "Paste a valid Solana transaction signature." });
  try {
    const valid = await verifySolanaTransfer(signature);
    if (!valid) return response.status(401).json({ error: "No confirmed 0.3 SOL transfer to the Lokos treasury was found in that transaction." });
    return response.json({ token: issueSession("payment"), source: "payment" });
  } catch {
    return response.status(503).json({ error: "Solana verification is temporarily unavailable. Try again in a moment." });
  }
});

const isProduction = process.env.NODE_ENV === "production";
if (isProduction) {
  app.use(express.static(path.join(__dirname, "dist")));
  app.use((_request, response) => response.sendFile(path.join(__dirname, "dist/index.html")));
} else {
  const vite = await createViteServer({ server: { middlewareMode: true, allowedHosts: true } });
  app.use(vite.middlewares);
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Lokos server listening on port ${PORT}`);
});