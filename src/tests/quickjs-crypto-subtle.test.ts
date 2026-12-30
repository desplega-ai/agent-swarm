import { describe, expect, test } from "bun:test";
import { SANDBOX_PRELUDE } from "../scripts-runtime/executors/quickjs-prelude";

const toHex = (buf: ArrayBuffer): string =>
  Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

const loadPreludeCrypto = () => {
  const start = SANDBOX_PRELUDE.indexOf("const MAX_DIGEST_INPUT_BYTES");
  const end = SANDBOX_PRELUDE.indexOf("const subtle = Object.freeze({ digest });");
  const snippet = SANDBOX_PRELUDE.slice(start, end);
  return new Function(`${snippet}\nreturn { digest, MAX_DIGEST_INPUT_BYTES };`)() as {
    digest: (algorithm: unknown, data: unknown) => Promise<ArrayBuffer>;
    MAX_DIGEST_INPUT_BYTES: number;
  };
};

describe("QuickJS crypto.subtle.digest (SHA-256)", () => {
  const { digest, MAX_DIGEST_INPUT_BYTES } = loadPreludeCrypto();

  test("matches NIST SHA-256 vectors for empty, abc, and multi-block inputs", async () => {
    const enc = new TextEncoder();
    expect(toHex(await digest("SHA-256", enc.encode("")))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(toHex(await digest("sha-256", enc.encode("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(
      toHex(
        await digest(
          { name: "SHA-256" },
          enc.encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        ),
      ),
    ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  });

  test("handles ArrayBuffer and typed array subviews with non-zero byteOffset", async () => {
    const full = new TextEncoder().encode("xxabcyy");
    const subview = full.subarray(2, 5);
    const bufferCopy = subview.slice().buffer;
    const expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(toHex(await digest("SHA-256", subview))).toBe(expected);
    expect(toHex(await digest("SHA-256", bufferCopy))).toBe(expected);
  });

  test("rejects unsupported algorithms, non-BufferSource inputs, and oversized buffers", async () => {
    await expect(digest("SHA-1", new Uint8Array())).rejects.toThrow("SHA-256 only");
    await expect(digest({ name: "SHA-512" }, new Uint8Array())).rejects.toThrow("SHA-256 only");
    await expect(digest("SHA-256", "not-bytes")).rejects.toThrow(TypeError);
    await expect(digest("SHA-256", new Uint8Array(MAX_DIGEST_INPUT_BYTES + 1))).rejects.toThrow(
      RangeError,
    );
  });
});
