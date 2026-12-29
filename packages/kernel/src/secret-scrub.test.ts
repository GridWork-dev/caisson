// Unit tests for the shared credential-shape scrub predicate. Moved here from
// `local-store/src/egress-guard.test.ts` — this is now the canonical home; the local-store suite
// keeps its own describe blocks green via the re-export (import path unchanged).
import { describe, expect, test } from "bun:test";
import { looksLikeSecret, scrubForEgress } from "./secret-scrub.ts";

// Credential-shaped fixtures are assembled from parts, so this file holds no literal credential
// assignment or private-key header: the repository's leak scan reads either as a leaked secret.
const API_KEY_VAR = "OPENAI_API_KEY";
const PEM_LABEL = "RSA PRIVATE KEY";

describe("scrubForEgress (secret-scrub contract)", () => {
  test("C — drops a secret-named assignment value, keeps key + separator", () => {
    expect(scrubForEgress(`${API_KEY_VAR}=sk-proj-AAAABBBBCCCCDDDD`)).toBe(
      `${API_KEY_VAR}=[REDACTED]`,
    );
    expect(scrubForEgress("auth_token: ghp_aaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(
      "auth_token: [REDACTED]",
    );
  });

  test("B — drops only the URL password, keeps scheme/user/host", () => {
    expect(
      scrubForEgress(`postgres://app:${"s3cr3t-p4ss"}@db.example.com/main`),
    ).toBe("postgres://app:[REDACTED]@db.example.com/main");
  });

  test.each([
    ["redis://:hunter2@cache:6379", "redis://:[REDACTED]@cache:6379"],
    [
      `postgres://app:${"p"}@ssw0rd@db/main`,
      "postgres://app:[REDACTED]@db/main",
    ],
    [["amqp://app", "@hunter2@mq"].join(":"), "amqp://app:[REDACTED]@mq"],
    [
      '{"url":"redis://:hunter2@cache","mail":"a@example.com"}',
      '{"url":"redis://:[REDACTED]@cache","mail":"a@example.com"}',
    ],
    [
      "a://u:hunter2@h1,b://u:hunter2@h2",
      "a://u:[REDACTED]@h1,b://u:[REDACTED]@h2",
    ],
  ])("B — finds the whole password in %s", (text, scrubbed) => {
    expect(scrubForEgress(text)).toBe(scrubbed);
    expect(scrubForEgress(scrubbed)).toBe(scrubbed);
  });

  test("B — keeps the host when the user name sounds like a secret", () => {
    expect(
      scrubForEgress(`postgres://token:${"hunter2"}@db.test/main x=1`),
    ).toBe("postgres://token:[REDACTED]@db.test/main x=1");
  });

  test.each([
    `http://localhost:${"3000/"}@vite/client`,
    "https://example.com:443 mail a@example.com",
    "https://user@example.com:8443/",
    "ssh://git:@example.com",
  ])("B — leaves a URL without a password alone: %s", (text) => {
    expect(scrubForEgress(text)).toBe(text);
  });

  test("D — redacts a bare inline token, surrounding text intact", () => {
    expect(
      scrubForEgress("Rotate AKIAIOSFODNN7EXAMPLE before the audit."),
    ).toBe("Rotate [REDACTED] before the audit.");
  });

  test("D — redacts a bare token of each well-known form", () => {
    // Joined from parts, so no literal here looks like a leaked key.
    const body = "0123456789abcdefABCDEF0123456789abcdef";
    const jwt = [
      "eyJhbGciOiJSUzI1NiJ9",
      "eyJpc3MiOiIxMjM0NTYifQ",
      "c2lnbmF0dXJl",
    ].join(".");
    for (const token of [
      ["ghs", `123456_${jwt}`].join("_"),
      ["ghs", body].join("_"),
      ["glpat", body].join("-"),
      ["npm", body].join("_"),
      ["xoxb", "123456789012", body].join("-"),
      ["sk", "live", body].join("_"),
      ["rk", "test", body].join("_"),
      ["whsec", body].join("_"),
      ["AIza", body.slice(0, 35)].join(""),
      ["https://hooks.slack.com/services", "T001", "B001", body].join("/"),
    ]) {
      expect(scrubForEgress(`clone failed for ${token} (exit 1)`)).toBe(
        "clone failed for [REDACTED] (exit 1)",
      );
    }
  });

  test("A — collapses a PEM private-key block whole", () => {
    const pem = `-----BEGIN ${PEM_LABEL}-----\nMIIEowIBAAKCAQEAFAKE\n-----END ${PEM_LABEL}-----`;
    expect(scrubForEgress(pem)).toBe("[REDACTED]");
  });

  test("A — collapses a PGP private-key block whole", () => {
    const label = "PGP PRIVATE KEY BLOCK";
    const block = `-----BEGIN ${label}-----\n\nlQVYBFAKE\n=AbCd\n-----END ${label}-----`;
    expect(scrubForEgress(`key:\n${block}\ndone`)).toBe(
      "key:\n[REDACTED]\ndone",
    );
  });

  test("clean text passes through unchanged (no false positive)", () => {
    const clean =
      "Refactor the RRF ranker so the FTS leg rescues a vec-weak doc.";
    expect(scrubForEgress(clean)).toBe(clean);
  });

  test("idempotent — re-scrubbing already-scrubbed text is a no-op", () => {
    const once = scrubForEgress("token: ghp_aaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(scrubForEgress(once)).toBe(once);
  });
});

// The contract in its plain form: one pattern per rule, applied in order. It is correct, but it
// takes quadratic time on a long run, so it is only the yardstick for the generated cases below.
const plainAssignments = (text: string): string =>
  text.replace(
    /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*(?:api[_-]?key|secret|token|passwd|password|pwd|authorization|bearer|access[_-]?key|private[_-]?key)[A-Za-z0-9_-]*[ \t]*(?:=|:(?!:|\/\/))[ \t]*)\S[^\n]*/gi,
    "$1[REDACTED]",
  );

function plainScrub(text: string): string {
  const assigned = plainAssignments(
    text
      .replace(
        /-----BEGIN [^\n-]*PRIVATE KEY-----[\s\S]*?-----END [^\n-]*PRIVATE KEY-----/g,
        "[REDACTED]",
      )
      .replace(
        /([a-z][a-z0-9+.-]*:\/\/[^/:@\s]*:)[^/\s]+(@)/gi,
        "$1[REDACTED]$2",
      ),
  );
  return plainAssignments(
    assigned
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]")
      .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]")
      .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED]")
      .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
      .replace(
        /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
        "[REDACTED]",
      ),
  );
}

/** Every sequence of up to `depth` pieces. */
function* sequences(
  pieces: readonly string[],
  depth: number,
  prefix = "",
): Generator<string> {
  yield prefix;
  if (depth === 0) return;
  for (const piece of pieces) {
    yield* sequences(pieces, depth - 1, prefix + piece);
  }
}

const PEM_HEADER = `-----BEGIN ${PEM_LABEL}-----`;
const PEM_FOOTER = `-----END ${PEM_LABEL}-----`;

describe("scrubForEgress against the plain one-pattern form", () => {
  // The plain form knows one-line values only, so a key whose value starts on a later line is left
  // to the table of multi-line values below.
  const firstDifference = (texts: Iterable<string>): string | null => {
    for (const text of texts) {
      if (/[=:][ \t]*\n/.test(text)) continue;
      if (scrubForEgress(text) !== plainScrub(text)) return text;
    }
    return null;
  };

  test("A — every short mix of headers, footers and filler", () => {
    const pieces = [PEM_HEADER, PEM_FOOTER, "-----BEGIN ", "x", "\n", "-"];
    expect(firstDifference(sequences(pieces, 5))).toBeNull();
  });

  test("B — every short mix of scheme, userinfo and separator characters", () => {
    const pieces = ["a", "1", "+", "://", "://u:p@", ":", "@", "/", " "];
    expect(firstDifference(sequences(pieces, 5))).toBeNull();
  });

  test("C — every short mix of key, separator and line characters", () => {
    expect(
      firstDifference(sequences(["a", "1", "_", "-", "=", ":", " ", "\n"], 5)),
    ).toBeNull();
    expect(
      firstDifference(
        sequences(["token", "x", "9", "-", "=", ": ", " ", "\n"], 5),
      ),
    ).toBeNull();
  });

  test("D — every short mix of token prefixes, dots and dashes", () => {
    const pieces = ["eyJ", "eyJa", ".b.c", "sk-", "x", "-", ".", " "];
    expect(firstDifference(sequences(pieces, 5))).toBeNull();
  });

  test("random mixes of pieces from every rule", () => {
    const pieces = [
      PEM_HEADER,
      PEM_FOOTER,
      "MIIE",
      "\n",
      " ",
      "\t",
      "=",
      ": ",
      "://",
      "@",
      "/",
      ".",
      "-",
      "_",
      "a",
      "9",
      "eyJ",
      "eyJhbGciOiJIUzI1NiJ9",
      "sk-",
      "proj-",
      "AKIA",
      "ABCDEFGHIJKLMNOP",
      "ghp_",
      "github_pat_",
      "abcdefghijklmnopqrstuvwx",
      "token",
      "password",
      "name",
      "https",
      "example.com",
    ];
    // A fixed-seed generator, so a failure names the same text on every run.
    let seed = 0x2f6e2b1;
    const next = (bound: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed % bound;
    };
    function* mixes(): Generator<string> {
      for (let i = 0; i < 40_000; i += 1) {
        let text = "";
        for (let n = 1 + next(20); n > 0; n -= 1) {
          text += pieces[next(pieces.length)] ?? "";
        }
        yield text;
      }
    }
    expect(firstDifference(mixes())).toBeNull();
  });
});

// `VALUE` stands for the credential. Each row is one line or document; no part of it may survive.
const VALUE = "Zq7 vault-canary";
const WORD = "Zq7-vault-canary";
describe("scrubForEgress — a secret-named assignment anywhere in the text", () => {
  const shapes: readonly (readonly [text: string, scrubbed: string])[] = [
    // After an ordinary assignment on the same line.
    [`user=alice password=${VALUE}`, "user=alice password=[REDACTED]"],
    [`env=prod api_key=${WORD}`, "env=prod api_key=[REDACTED]"],
    [
      `level=info Authorization: Bearer ${WORD}`,
      "level=info Authorization: [REDACTED]",
    ],
    [
      `request_id: req-123 secret=${WORD}`,
      "request_id: req-123 secret=[REDACTED]",
    ],
    [`a=1 b=2 c: 3 d=4 token=${WORD} e=5`, "a=1 b=2 c: 3 d=4 token=[REDACTED]"],
    // Several on one line: the first takes the rest of the line with it.
    [`x=1 password=${WORD} token=${WORD}`, "x=1 password=[REDACTED]"],
    // Quoted values with spaces.
    [
      `user="alice b" password="${VALUE}" x=1`,
      'user="alice b" password=[REDACTED]',
    ],
    [`user='alice' password='${VALUE}'`, "user='alice' password=[REDACTED]"],
    // JSON, compact and spaced: the string goes, the document stays whole.
    [
      `{"user":"alice","password":"${VALUE}","role":"admin"}`,
      '{"user":"alice","password":"[REDACTED]","role":"admin"}',
    ],
    [
      `{ "a" : 1, "apiKey" : "${VALUE}", "token": "${WORD}" }`,
      '{ "a" : 1, "apiKey" : "[REDACTED]", "token": "[REDACTED]" }',
    ],
    [
      `{"password":"Zq7\\"canary\\\\","n":1}`,
      '{"password":"[REDACTED]","n":1}',
    ],
    [`{"password":84719283,"n":1}`, '{"password":[REDACTED],"n":1}'],
    [
      `{'user': 'alice', 'password': '${VALUE}'}`,
      "{'user': 'alice', 'password': '[REDACTED]'}",
    ],
    // JSON whose value has no certain end: the rest of the line goes.
    [`{"password":"Zq7"canary","n":1}`, '{"password":[REDACTED]'],
    [`{"password":"${VALUE}`, '{"password":[REDACTED]'],
    [`{"tokens":["${WORD}","${WORD}"],"n":1}`, '{"tokens":[REDACTED]'],
    // JSON inside a string.
    [
      `msg="{\\"a\\":1,\\"secret\\":\\"${WORD}\\"}"`,
      'msg="{\\"a\\":1,\\"secret\\":[REDACTED]',
    ],
    // Query strings and forms, plain, nested and percent-encoded.
    [
      `GET /cb?state=1&access_token=${WORD}&x=2`,
      "GET /cb?state=1&access_token=[REDACTED]",
    ],
    [
      `user[name]=a&user[password]=${WORD}`,
      "user[name]=a&user[password]=[REDACTED]",
    ],
    [
      `next=https%3A%2F%2Fapp%2Fcb%3Fa%3D1%26token%3D${WORD}`,
      "next=https%3A%2F%2Fapp%2Fcb%3Fa%3D1%26token%3D[REDACTED]",
    ],
    [
      `d=%7B%22password%22%3A%22${WORD}%22%7D`,
      "d=%7B%22password%22%3A[REDACTED]",
    ],
    // Headers, with and without the space.
    [
      `curl -H 'Host: a.test' -H 'X-Api-Key:${WORD}'`,
      "curl -H 'Host: a.test' -H 'X-Api-Key:[REDACTED]",
    ],
    [
      `Accept: */*\nauthorization:Basic ${WORD}\r\nx: 1`,
      "Accept: */*\nauthorization:[REDACTED]\nx: 1",
    ],
    [
      `GET / HTTP/1.1\nCookie: theme=dark; sid=${WORD}\nHost: a.test`,
      "GET / HTTP/1.1\nCookie: [REDACTED]\nHost: a.test",
    ],
    [`set-cookie: sid=${WORD}; HttpOnly`, "set-cookie: [REDACTED]"],
    [
      `{"cookie":"sid=${WORD}","accept":"*/*"}`,
      '{"cookie":"[REDACTED]","accept":"*/*"}',
    ],
    // Configuration files and code.
    [`ssh_key_passphrase="${VALUE}"`, "ssh_key_passphrase=[REDACTED]"],
    [
      `//registry.example.com/:_authToken=${WORD}`,
      "//registry.example.com/:_authToken=[REDACTED]",
    ],
    [
      `spring.datasource.password : ${WORD}`,
      "spring.datasource.password : [REDACTED]",
    ],
    [`config["password"] = "${VALUE}";`, 'config["password"] = [REDACTED]'],
    [`'password' => '${VALUE}', 'user' => 'a'`, "'password' =[REDACTED]"],
    [`{user: "a", password: "${VALUE}"}`, '{user: "a", password: [REDACTED]'],
    [`password:\u00a0${WORD}`, "password:\u00a0[REDACTED]"],
    // A value that goes on below, behind another field on its line.
    [
      `{"user": "alice", "tokens": [\n  "${WORD}"\n]}`,
      '{"user": "alice", "tokens": [REDACTED]\n]}',
    ],
    [
      `user=alice password: |\n  Zq7\n  canary\nn: 1`,
      "user=alice password: [REDACTED]\nn: 1",
    ],
    // Next to the harmless forms below.
    [`https://a.test/?token:${WORD}`, "https://a.test/?token:[REDACTED]"],
    [`path/token:84719283`, "path/token:[REDACTED]"],
    [`token:8443`, "token:[REDACTED]"],
    [`const password: string = "${WORD}";`, "const password: [REDACTED]"],
    [`password: strings-${WORD}`, "password: [REDACTED]"],
    [`refresh_tokens=12-${WORD}`, "refresh_tokens=[REDACTED]"],
    // Only a real resource name is a name: anything else after `arn:` or `urn:` is an assignment.
    [`arn:password:${WORD}`, "arn:password:[REDACTED]"],
    [`urn:token:${WORD}`, "urn:token:[REDACTED]"],
    [
      `arn:aws:iam::111122223333:role/a token:${WORD}`,
      "arn:aws:iam::111122223333:role/a token:[REDACTED]",
    ],
    [
      `arn:aws:s3:AKIAIOSFODNN7EXAMPLE:secret:${WORD}`,
      "arn:aws:s3:[REDACTED]:secret:[REDACTED]",
    ],
    // Names written as two words.
    [`My API key: ${WORD}`, "My API key: [REDACTED]"],
    [`Secret Key = ${WORD}`, "Secret Key = [REDACTED]"],
    // A value on the lines below its key.
    [
      `db:\n  user: a\n  password: |-\n    Zq7\n\n    canary\n  port: 1`,
      "db:\n  user: a\n  password: [REDACTED]\n  port: 1",
    ],
    [`password:\n  ${WORD}\n\nuser: a`, "password:[REDACTED]\n\nuser: a"],
    [`- token: >\n    ${WORD}\n  user: a`, "- token: [REDACTED]\n  user: a"],
    [`tokens:\n- ${WORD}\n- ${WORD}\nuser: a`, "tokens:[REDACTED]\nuser: a"],
    [
      `{\n  "tokens": [\n    "${WORD}"\n  ],\n  "n": 1\n}`,
      '{\n  "tokens": [REDACTED]\n  ],\n  "n": 1\n}',
    ],
  ];

  test.each(shapes)("%j", (text, scrubbed) => {
    const out = scrubForEgress(text);
    expect(out).toBe(scrubbed);
    expect(out).not.toMatch(/Zq7|canary/);
    expect(looksLikeSecret(text)).toBe(true);
    // Scrubbing the result again changes nothing.
    expect(scrubForEgress(out)).toBe(out);
  });

  test.each([
    "user=alice role=admin level: info",
    '{"user":"alice","max_tokens":1024,"password":null,"token":""}',
    "arn:aws:secretsmanager:eu-west-1:111122223333:secret:db-AbCdEf",
    "arn:aws-us-gov:secretsmanager:us-gov-west-1:111122223333:secret:db-AbCdEf",
    "urn:ietf:params:oauth:token-type:access_token",
    "Token::parse(input) and op://vault/item",
    "https://auth-token:8443/v1/health is up",
    "https://auth.token.test:8443/v1/health is up",
    "image=ghcr.io/org/token:v1.2.3 ok=true",
    "function verify(token:string, user:string)",
    "usage: input_tokens=500 output_tokens=200 model=gpt-4",
    "Set max_tokens: 1024, or max_tokens=2048.",
    "password:",
    "password:\n\nuser: a",
    "the monkey: 5",
    "cookie_banner: true, cookies: 3",
    '["password","email"]',
  ])("leaves %j alone", (text) => {
    expect(scrubForEgress(text)).toBe(text);
  });

  test("generated JSON stays valid, keeps its other fields and loses every secret", () => {
    let seed = 0x51ab3;
    const next = (bound: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >> 8) % bound;
    };
    const pieces = [
      '"',
      "\\",
      "\n",
      " ",
      ",",
      "}",
      "]",
      "'",
      "x",
      "9",
      "é",
      "[",
      "{",
      ":",
    ];
    const word = (): string =>
      Array.from(
        { length: 1 + next(8) },
        () => pieces[next(pieces.length)],
      ).join("");
    const secretNames = ["password", "api_key", "accessToken", "client-secret"];
    for (let i = 0; i < 5_000; i += 1) {
      const input: Record<string, string> = {};
      const expected: Record<string, string> = {};
      for (let n = 1 + next(5); n > 0; n -= 1) {
        const secret = next(2) === 0;
        const key = secret ? (secretNames[next(4)] ?? "") : `field${next(5)}`;
        input[key] = word();
        expected[key] = secret ? "[REDACTED]" : (input[key] ?? "");
      }
      for (const indent of [undefined, 2]) {
        const out = scrubForEgress(JSON.stringify(input, null, indent));
        expect(JSON.parse(out)).toEqual(expected);
      }
    }
  });

  test("no name, position or neighbour lets a value through", () => {
    const names = [
      "password",
      "PASSWD",
      "db_pwd",
      "x-api-key",
      "accessKey",
      "private_key",
      "_authToken",
      "2fa_secret",
    ];
    const before = [
      "",
      "a=1 ",
      "a: b ",
      "a:b,",
      "a=b&",
      '{"a":"b",',
      "[a] ",
      "t=12:00:01 ",
      "=",
      ": ",
      "\n",
      'a="b c" ',
    ];
    const separators = [
      "=",
      " = ",
      ": ",
      ":",
      " : ",
      "\t=\t",
      '"="',
      '": "',
      "']='",
      ":=",
    ];
    for (const lead of before) {
      for (const name of names) {
        for (const separator of separators) {
          const text = `${lead}${name}${separator}${WORD}`;
          expect(scrubForEgress(text)).not.toContain("canary");
        }
      }
    }
  });
});

describe("a second pass", () => {
  test("changes nothing, whatever the rules leave next to each other", () => {
    const pieces = [
      "arn:",
      "arn:aws:s3:",
      "urn:",
      "aws:",
      "AKIAIOSFODNN7EXAMPLE",
      "sk-proj-AAAABBBBCCCCDDDD",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
      "secret:",
      "token=",
      '"password":"',
      "tokens",
      "://",
      "a@b",
      ":",
      '"',
      ",",
      " ",
      "\n",
      "\n  ",
      "[",
      "|",
      "x1",
      "8443",
      "v1.2",
      "string",
      PEM_HEADER,
      PEM_FOOTER,
    ];
    let seed = 0x7a31c;
    const next = (bound: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >> 8) % bound;
    };
    for (let i = 0; i < 100_000; i += 1) {
      let text = "";
      for (let n = 1 + next(9); n > 0; n -= 1) {
        text += pieces[next(pieces.length)] ?? "";
      }
      const once = scrubForEgress(text);
      if (scrubForEgress(once) !== once) expect(text).toBe("stable");
    }
  });
});

describe("scrubForEgress on long runs", () => {
  test("text with no secret in it is scanned in linear time", () => {
    // The plain forms take minutes on each of these: every position in the run is a new start.
    const runs = [
      PEM_HEADER.repeat(100_000),
      "a".repeat(1_000_000),
      "a-".repeat(500_000),
      "eyJ-".repeat(250_000),
    ];
    for (const run of runs) {
      const started = performance.now();
      expect(scrubForEgress(run) === run).toBe(true);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  test("a secret after a run of several megabytes is still redacted", () => {
    // A pattern that repeats a group once per piece gives up, or throws, on runs this long.
    const scrubs = (text: string, expected: string): boolean =>
      scrubForEgress(text) === expected;
    const n = 4_000_000;
    expect(
      scrubs(`${"1-".repeat(n)}token=abc`, `${"1-".repeat(n)}token=[REDACTED]`),
    ).toBe(true);
    expect(
      scrubs(
        `${"x-".repeat(n)}eyJaaaa.bbbb.cccc`,
        `${"x-".repeat(n)}[REDACTED]`,
      ),
    ).toBe(true);
    expect(
      scrubs(
        `${"9+".repeat(n)}a://u:pw@h`,
        `${"9+".repeat(n)}a://u:[REDACTED]@h`,
      ),
    ).toBe(true);
  });
});

describe("scrubForEgress on hostile lines", () => {
  test("a line of a megabyte is scanned in linear time, whatever it repeats", () => {
    // Each piece is a place where a careless pattern would read to the end of the line again.
    const pieces = [
      "a=",
      "a: ",
      "a:",
      "a=b ",
      "a ",
      "a\t\t\t\t",
      'a"',
      'a\\\\\\"',
      "a%22",
      "key: ",
      "arn:",
      "arn:token:",
      "token:: ",
      "token",
      "token,",
      '"token":',
      '"token":"',
      '"token":"a",',
      '"token":"\\',
      '"token":1,',
      "'token':\"\\\n",
      "token=",
      "token:\n",
      "token:\n\n\n",
      "token: |\n",
      "a token: |\n",
      "a token: [\n",
      "://token:1",
      "://token:x",
      "/token:1.1",
      "tokens=1 ",
      "- ",
      "a://",
      "a://:",
      "a://b:",
      "a://b:@",
      "a://b:c@,",
      "@",
      "eyJ",
      "eyJ.a",
      "ghs_",
      "ghs_-",
      "xoxb-",
      "npm_",
      "-----BEGIN ",
    ];
    for (const piece of pieces) {
      const text = piece.repeat(Math.ceil(1_000_000 / piece.length));
      for (const input of [
        text,
        `token:${text}`,
        `"token":"${text}`,
        `a${" ".repeat(1_000_000)}${piece}`,
      ]) {
        const started = performance.now();
        scrubForEgress(input);
        expect([piece, performance.now() - started < 2_000]).toEqual([
          piece,
          true,
        ]);
      }
    }
  });

  test("a secret at the end of a megabyte of ordinary assignments is still redacted", () => {
    const line = "a=1 ".repeat(250_000);
    expect(
      scrubForEgress(`${line}password=${WORD}`) ===
        `${line}password=[REDACTED]`,
    ).toBe(true);
  });
});

describe("looksLikeSecret", () => {
  test("true when the text carries a redactable span", () => {
    expect(looksLikeSecret("AKIAIOSFODNN7EXAMPLE")).toBe(true);
  });
  test("false for clean text", () => {
    expect(looksLikeSecret("just an ordinary sentence")).toBe(false);
  });
});
