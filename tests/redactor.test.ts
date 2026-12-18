import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  redact,
  redactAndTruncate,
  isSensitivePath,
  shannonEntropy,
  REDACTED,
} from "../src/core/redactor.js";

const HIGH_ENTROPY = "aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4bC6d";

describe("token shapes", () => {
  const cases: Array<[string, string]> = [
    ["sk- key", "key is sk-proj-abcdefghijklmnopqrstuvwxyz123456"],
    ["ghp_", "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"],
    ["gho_", "gho_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"],
    ["ghs_", "ghs_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"],
    ["github_pat_", "github_pat_" + "11ABCDEFG0abcdefghij_klmnopqrstuvwxyz0123456789"],
    ["AWS AKIA", "AKIA" + "IOSFODNN7EXAMPLE"],
    ["Slack token", "xoxb-" + "123456789012-abcdefABCDEF"],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpM"],
  ];
  for (const [name, secret] of cases) {
    test(name, () => {
      const r = redact(`before ${secret} after`);
      assert.ok(r.text.includes(REDACTED), r.text);
      assert.ok(!r.text.includes(secret.slice(-12)), r.text);
      assert.ok(r.text.startsWith("before ") && r.text.endsWith(" after"));
      assert.equal(r.count, 1);
    });
  }

  test("PEM private key block, multi-line", () => {
    const pem =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAxyz\nabc123def456\n-----END RSA PRIVATE KEY-----";
    const r = redact(`x\n${pem}\ny`);
    assert.equal(r.text, `x\n${REDACTED}\ny`);
    assert.equal(r.count, 1);
  });

  test("PEM block with END cut off is still redacted", () => {
    const r = redact("a\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq");
    assert.equal(r.text, `a\n${REDACTED}`);
  });

  test("Bearer token keeps the scheme", () => {
    const r = redact("Authorization header: Bearer abcdef1234567890xyz");
    assert.ok(r.text.includes(`Bearer ${REDACTED}`));
    assert.ok(!r.text.includes("abcdef1234567890xyz"));
  });

  test("URL credentials", () => {
    const r = redact("clone https://alice:s3cretpw@github.com/org/repo.git now");
    assert.equal(r.text, `clone https://${REDACTED}@github.com/org/repo.git now`);
    assert.equal(r.count, 1);
  });

  test("URL without credentials is untouched", () => {
    const s = "see https://example.com:8080/path?a=b@c";
    assert.equal(redact(s).text, s);
  });
});

describe("key-value assignments", () => {
  for (const key of ["api_key", "API-KEY", "apikey", "secret", "token", "password", "passwd"]) {
    test(`${key} = value`, () => {
      const r = redact(`${key}=hunter2value`);
      assert.equal(r.text, `${key}=${REDACTED}`);
      assert.equal(r.count, 1);
    });
  }

  test("colon separator with spaces", () => {
    assert.equal(redact("password:   hunter2").text, `password:   ${REDACTED}`);
  });

  test("prefixed env var name keeps the full key", () => {
    assert.equal(redact("GITHUB_TOKEN=abc123").text, `GITHUB_TOKEN=${REDACTED}`);
  });

  test("JSON quoted key and value", () => {
    const r = redact('{"password": "my pass phrase", "user": "bob"}');
    assert.equal(r.text, `{"password": ${REDACTED}, "user": "bob"}`);
  });

  test("authorization consumes its scheme and token", () => {
    const r = redact("authorization: Basic dXNlcjpwYXNz");
    assert.equal(r.text, `authorization: ${REDACTED}`);
    assert.equal(r.count, 1);
  });

  test("does not swallow the next line when value is missing", () => {
    assert.equal(redact("password:\nnext line").text, "password:\nnext line");
  });

  test("unrelated keys are untouched", () => {
    const s = "max_tokens: 100\nname=ctx-handover";
    assert.equal(redact(s).text, s);
  });

  test("a value caught by a token shape is not double counted", () => {
    const r = redact("token=" + "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
    assert.equal(r.text, `token=${REDACTED}`);
    assert.equal(r.count, 1);
  });
});

describe("entropy fallback", () => {
  test("entropy helper", () => {
    assert.equal(shannonEntropy(""), 0);
    assert.equal(shannonEntropy("aaaa"), 0);
    assert.equal(shannonEntropy("abcd"), 2);
    assert.ok(shannonEntropy(HIGH_ENTROPY) >= 4.0);
  });

  test("redacts high-entropy value in a value position", () => {
    const r = redact(`session=${HIGH_ENTROPY}`);
    assert.equal(r.text, `session=${REDACTED}`);
    assert.equal(r.count, 1);
  });

  test("redacts after an opening quote", () => {
    assert.equal(redact(`x: "${HIGH_ENTROPY}"`).text, `x: "${REDACTED}"`);
  });

  test("ignores low-entropy long strings", () => {
    const s = `blob=${"1a".repeat(20)}`;
    assert.equal(redact(s).text, s);
  });

  test("ignores high-entropy strings shorter than 32 chars", () => {
    const s = "id=aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0x";
    assert.equal(s.split("=")[1]!.length, 31);
    assert.equal(redact(s).text, s);
  });

  test("ignores long strings outside a value position", () => {
    const s = `see ${HIGH_ENTROPY} for details`;
    assert.equal(redact(s).text, s);
  });

  test("ignores long all-letter identifiers", () => {
    const s = "name=abcdefghijklmnopqrstuvwxyzABCDEFGHIJ";
    assert.equal(redact(s).text, s);
  });
});

describe("sensitive filenames", () => {
  const sensitive = [
    ".env",
    ".env.local",
    "config/.env.production",
    "certs/server.pem",
    "keys/tls.key",
    "id_rsa",
    "home/.ssh/id_rsa.pub",
    "credentials.json",
    "aws/credentials",
    "C:\\proj\\.ENV",
    "SERVER.PEM",
  ];
  for (const p of sensitive) {
    test(`sensitive: ${p}`, () => assert.equal(isSensitivePath(p), true));
  }
  for (const p of ["src/env.ts", "README.md", "src/keyboard.ts", "pem.txt", "docs/credits.md"]) {
    test(`not sensitive: ${p}`, () => assert.equal(isSensitivePath(p), false));
  }
});

describe("redact-before-truncate", () => {
  const secret = "sk-" + "abcdefghijklmnopqrstuvwxyz0123456789";

  test("no truncation at exactly maxChars", () => {
    const r = redactAndTruncate("a".repeat(100), 100);
    assert.equal(r.truncated, false);
    assert.equal(r.text.length, 100);
  });

  test("truncates at maxChars + 1", () => {
    const r = redactAndTruncate("a".repeat(101), 100);
    assert.equal(r.truncated, true);
    assert.equal(r.text.length, 100);
  });

  test("keep end retains the tail", () => {
    const r = redactAndTruncate("0123456789", 4, "end");
    assert.equal(r.text, "6789");
    assert.equal(r.truncated, true);
  });

  test("maxChars 0 yields empty text", () => {
    const r = redactAndTruncate("abc", 0);
    assert.deepEqual({ t: r.text, tr: r.truncated }, { t: "", tr: true });
  });

  test("cut inside a secret leaves no fragment (keep start)", () => {
    const input = "a".repeat(20) + " " + secret + " tail";
    // Cut point lands inside the secret.
    const r = redactAndTruncate(input, 26);
    assert.ok(!r.text.includes("sk-"), r.text);
    assert.ok(!r.text.includes("abcde"), r.text);
    assert.ok(r.text.startsWith("a".repeat(20) + " "), r.text);
    assert.equal(r.count, 1);
  });

  test("cut inside a secret leaves no fragment (keep end)", () => {
    const input = "head " + secret + "b".repeat(20);
    // Tail window starts partway into the secret.
    const r = redactAndTruncate(input, 20 + 10);
    assert.ok(!r.text.includes("0123456789"), r.text);
    assert.ok(!r.text.includes("wxyz"), r.text);
  });

  test("naive truncate-then-redact would leak, ours does not", () => {
    const input = "x".repeat(10) + " " + secret;
    const naiveCut = input.slice(0, 11 + 25);
    // 25 chars of secret is a fragment the shape rule no longer matches... or does
    // match; either way the full-text order is the guarantee:
    const r = redactAndTruncate(input, 11 + 25);
    assert.ok(!r.text.includes(secret.slice(3, 15)));
    assert.ok(naiveCut.includes(secret.slice(3, 15)));
  });

  test("truncation is judged on redacted length", () => {
    // 60-char secret collapses to 10 chars, so it fits within 20.
    const long = "sk-" + "a1".repeat(30);
    const r = redactAndTruncate(long, 20);
    assert.equal(r.truncated, false);
    assert.equal(r.text, REDACTED);
  });
});
