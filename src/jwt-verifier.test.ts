import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";

import { ConnectAuthJwtVerifier } from "./jwt-verifier.js";
import type { PublicConfig } from "./types.js";
import { expectedConnectAuthIssuers } from "./urls.js";

const PUBLIC_CONFIG: PublicConfig = {
  contract_version: "2026-07-29",
  listing_slug: "demo-listing",
  issuer: "https://api.example.com/connect-auth/tenants/demo-listing",
  jwks_uri: "https://api.example.com/connect-auth/tenants/demo-listing/.well-known/jwks.json",
  authorization_server:
    "https://api.example.com/connect-auth/tenants/demo-listing",
  origin_resource: "https://mcp.example.com/mcp",
  bundle_proxy_resource: "https://mcp.mcpbundles.com/bundle/demo-listing",
  scopes_supported: ["mcp:tools"],
};

interface GoldenToken {
  issuer: string;
  origin_resource: string;
  bundle_proxy_resource: string;
  expected: {
    user_id: string;
    organization_id: string;
    email: string;
    roles: string[];
    client_id: string;
    scopes: string[];
  };
  jwks: { keys: JWK[] };
  token: string;
}

const GOLDEN_ES384: GoldenToken = JSON.parse(
  readFileSync(
    new URL("./fixtures/golden_access_token_es384.json", import.meta.url),
    "utf8",
  ),
);

const GOLDEN_CONFIG: PublicConfig = {
  ...PUBLIC_CONFIG,
  issuer: GOLDEN_ES384.issuer,
  origin_resource: GOLDEN_ES384.origin_resource,
  bundle_proxy_resource: GOLDEN_ES384.bundle_proxy_resource,
};

function verifierFor(
  keys: JWK[],
  publicConfig: PublicConfig = PUBLIC_CONFIG,
): ConnectAuthJwtVerifier {
  return new ConnectAuthJwtVerifier({
    publicConfig,
    fetch: async () => new Response(JSON.stringify({ keys }), { status: 200 }),
  });
}

async function signingKey(alg: string, kid: string) {
  const { privateKey, publicKey } = await generateKeyPair(alg);
  const publicJwk: JWK = { ...(await exportJWK(publicKey)), kid, alg, use: "sig" };
  const sign = (
    overrides: { kid?: string; expiresAt?: number | string } = {},
  ): Promise<string> =>
    new SignJWT({ scope: "mcp:tools", client_id: "client-1" })
      .setProtectedHeader({ alg, kid: overrides.kid ?? kid })
      .setIssuer(PUBLIC_CONFIG.issuer)
      .setSubject("user-1")
      .setAudience(PUBLIC_CONFIG.origin_resource)
      .setExpirationTime(overrides.expiresAt ?? "2h")
      .sign(privateKey);
  return { publicJwk, sign };
}

describe("ConnectAuthJwtVerifier signing algorithms", () => {
  it("verifies the golden ES384 access token", async () => {
    const verified = await verifierFor(
      GOLDEN_ES384.jwks.keys,
      GOLDEN_CONFIG,
    ).verifyAccessToken(GOLDEN_ES384.token);

    assert.ok(verified);
    assert.equal(verified.subject, GOLDEN_ES384.expected.user_id);
    assert.equal(verified.clientId, GOLDEN_ES384.expected.client_id);
    assert.equal(verified.organizationId, GOLDEN_ES384.expected.organization_id);
    assert.equal(verified.email, GOLDEN_ES384.expected.email);
    assert.deepEqual(verified.roles, GOLDEN_ES384.expected.roles);
    assert.deepEqual(verified.scopes, GOLDEN_ES384.expected.scopes);
  });

  it("verifies ES256 and ES384 tokens from one key set", async () => {
    const p256 = await signingKey("ES256", "p256");
    const p384 = await signingKey("ES384", "p384");
    const verifier = verifierFor([p256.publicJwk, p384.publicJwk]);

    assert.ok(await verifier.verifyAccessToken(await p256.sign()));
    assert.ok(await verifier.verifyAccessToken(await p384.sign()));
  });

  for (const [tokenAlg, keyAlg] of [
    ["ES384", "ES256"],
    ["ES256", "ES384"],
  ] as const) {
    it(`rejects an ${tokenAlg} token that names an ${keyAlg} key`, async () => {
      const published = await signingKey(keyAlg, "tenant-key");
      const other = await signingKey(tokenAlg, "tenant-key");
      const token = await other.sign();

      assert.equal(await verifierFor([published.publicJwk]).verifyAccessToken(token), null);

      const { alg: _alg, ...withoutAlg } = published.publicJwk;
      assert.equal(await verifierFor([withoutAlg]).verifyAccessToken(token), null);
    });
  }

  for (const alg of ["ES512", "RS256"]) {
    it(`rejects ${alg} even when the tenant publishes the key`, async () => {
      const key = await signingKey(alg, "tenant-key");
      const verified = await verifierFor([key.publicJwk]).verifyAccessToken(await key.sign());
      assert.equal(verified, null);
    });
  }

  it("still checks issuer, audience and expiry on ES384 tokens", async () => {
    const { keys } = GOLDEN_ES384.jwks;
    const otherIssuer = { ...GOLDEN_CONFIG, issuer: PUBLIC_CONFIG.issuer };
    const otherAudience = {
      ...GOLDEN_CONFIG,
      origin_resource: PUBLIC_CONFIG.origin_resource,
      bundle_proxy_resource: PUBLIC_CONFIG.bundle_proxy_resource,
    };
    assert.equal(
      await verifierFor(keys, otherIssuer).verifyAccessToken(GOLDEN_ES384.token),
      null,
    );
    assert.equal(
      await verifierFor(keys, otherAudience).verifyAccessToken(GOLDEN_ES384.token),
      null,
    );

    const p384 = await signingKey("ES384", "p384");
    const expired = await p384.sign({ expiresAt: 1_700_000_000 });
    assert.equal(await verifierFor([p384.publicJwk]).verifyAccessToken(expired), null);
  });
});

describe("ConnectAuthJwtVerifier", () => {
  it("verifies ES256 access tokens against tenant JWKS", async () => {
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const publicJwk = await exportJWK(publicKey);
    publicJwk.kid = "test-key";
    publicJwk.alg = "ES256";
    publicJwk.use = "sig";

    const fetchMock: typeof fetch = async (input) => {
      if (String(input) === PUBLIC_CONFIG.jwks_uri) {
        return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const token = await new SignJWT({
      scope: "mcp:tools",
      client_id: "client-1",
    })
      .setProtectedHeader({ alg: "ES256", kid: "test-key" })
      .setIssuer(PUBLIC_CONFIG.issuer)
      .setSubject("user-1")
      .setAudience(PUBLIC_CONFIG.origin_resource)
      .setExpirationTime("2h")
      .sign(privateKey);

    const verifier = new ConnectAuthJwtVerifier({
      publicConfig: PUBLIC_CONFIG,
      fetch: fetchMock,
    });

    const verified = await verifier.verifyAccessToken(token);
    assert.ok(verified);
    assert.equal(verified?.subject, "user-1");
    assert.equal(verified?.clientId, "client-1");
    assert.deepEqual(verified?.scopes, ["mcp:tools"]);
  });

  it("rejects tokens missing required scopes", async () => {
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const publicJwk = await exportJWK(publicKey);
    publicJwk.kid = "test-key";
    publicJwk.alg = "ES256";

    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });

    const token = await new SignJWT({ scope: "other", client_id: "client-1" })
      .setProtectedHeader({ alg: "ES256", kid: "test-key" })
      .setIssuer(PUBLIC_CONFIG.issuer)
      .setSubject("user-1")
      .setAudience(PUBLIC_CONFIG.origin_resource)
      .setExpirationTime("2h")
      .sign(privateKey);

    const verifier = new ConnectAuthJwtVerifier({
      publicConfig: PUBLIC_CONFIG,
      requiredScopes: ["mcp:tools"],
      fetch: fetchMock,
    });

    const verified = await verifier.verifyAccessToken(token);
    assert.equal(verified, null);
  });

  it("rejects tokens missing client_id even when azp is present", async () => {
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const publicJwk = await exportJWK(publicKey);
    publicJwk.kid = "test-key";
    publicJwk.alg = "ES256";

    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });

    const token = await new SignJWT({ scope: "mcp:tools", azp: "client-1" })
      .setProtectedHeader({ alg: "ES256", kid: "test-key" })
      .setIssuer(PUBLIC_CONFIG.issuer)
      .setSubject("user-1")
      .setAudience(PUBLIC_CONFIG.origin_resource)
      .setExpirationTime("2h")
      .sign(privateKey);

    const verifier = new ConnectAuthJwtVerifier({
      publicConfig: PUBLIC_CONFIG,
      fetch: fetchMock,
    });

    const verified = await verifier.verifyAccessToken(token);
    assert.equal(verified, null);
  });

  it("accepts issuer without trailing slash when public-config issuer has one", async () => {
    const publicConfig: PublicConfig = {
      ...PUBLIC_CONFIG,
      issuer: `${PUBLIC_CONFIG.issuer}/`,
    };
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const publicJwk = await exportJWK(publicKey);
    publicJwk.kid = "test-key";
    publicJwk.alg = "ES256";
    publicJwk.use = "sig";

    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });

    const token = await new SignJWT({
      scope: "mcp:tools",
      client_id: "client-1",
    })
      .setProtectedHeader({ alg: "ES256", kid: "test-key" })
      .setIssuer(PUBLIC_CONFIG.issuer)
      .setSubject("user-1")
      .setAudience(PUBLIC_CONFIG.origin_resource)
      .setExpirationTime("2h")
      .sign(privateKey);

    const verifier = new ConnectAuthJwtVerifier({
      publicConfig,
      fetch: fetchMock,
    });

    const verified = await verifier.verifyAccessToken(token);
    assert.ok(verified);
    assert.deepEqual(
      expectedConnectAuthIssuers(publicConfig.issuer),
      [publicConfig.issuer, PUBLIC_CONFIG.issuer],
    );
  });
});
