import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";
import type { FormField } from "./catalog";
import { type PendingFiles, resolveFileFields, sanitizeFileName } from "./form-file-model";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW = new Date("2026-11-06T12:15:00.123Z");
const STAMP = "20261106T121500123Z";

/** A fake upload: records each call in order, fails for paths listed in `failing`. */
function fakeUploader(failing: string[] = []) {
  const log: string[] = [];
  const upload = async (path: string, file: File) => {
    log.push(`upload ${path} (${file.size}b)`);
    if (failing.some((name) => path.endsWith(name))) {
      throw new Error("Larger than the agent-fs upload limit");
    }
    return path;
  };
  return { log, upload };
}

const contract: FormField = {
  name: "contract",
  label: "Contract",
  kind: "file",
  dir: "/apps/deals/uploads",
  required: true,
};

describe("file names", () => {
  test("sanitizes to a safe, non-empty name", () => {
    expect(sanitizeFileName("Q3 Contract (final).pdf")).toBe("Q3-Contract-final-.pdf");
    expect(sanitizeFileName("résumé.pdf")).toBe("resume.pdf");
    expect(sanitizeFileName("../../etc/passwd")).toBe("etc-passwd");
    expect(sanitizeFileName("???")).toBe("file");
  });
});

describe("resolveFileFields (the submit step before the chain)", () => {
  test("uploads pending files and returns their paths for $form", async () => {
    const { log, upload } = fakeUploader();
    const pending: PendingFiles = { contract: [new File(["%PDF"], "deal.pdf")] };
    const result = await resolveFileFields({
      fields: [contract],
      read: () => undefined,
      pending,
      upload,
      now: NOW,
      nonce: "n0",
    });
    const path = `/apps/deals/uploads/${STAMP}-n0-1-deal.pdf`;
    expect(log).toEqual([`upload ${path} (4b)`]);
    expect(result).toEqual({ ok: true, values: { contract: path }, writes: { contract: path } });
  });

  test("the chain runs only after every upload resolved", async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const submit = (async () => {
      const result = await resolveFileFields({
        fields: [contract],
        read: () => undefined,
        pending: { contract: [new File(["x"], "a.pdf")] },
        upload: async (path) => {
          order.push("upload started");
          await gate;
          order.push("upload done");
          return path;
        },
        now: NOW,
        nonce: "n0",
      });
      if (result.ok) order.push(`chain $form.contract=${String(result.values.contract)}`);
    })();
    await Promise.resolve();
    expect(order).toEqual(["upload started"]);
    release();
    await submit;
    expect(order).toEqual([
      "upload started",
      "upload done",
      `chain $form.contract=/apps/deals/uploads/${STAMP}-n0-1-a.pdf`,
    ]);
  });

  test("multiple appends uploads to attached paths", async () => {
    const { upload } = fakeUploader();
    const result = await resolveFileFields({
      fields: [{ ...contract, multiple: true }],
      read: () => ["/apps/deals/old.pdf"],
      pending: { contract: [new File(["1"], "a.pdf"), new File(["2"], "b.pdf")] },
      upload,
      now: NOW,
      nonce: "n0",
    });
    expect(result.ok && result.values.contract).toEqual([
      "/apps/deals/old.pdf",
      `/apps/deals/uploads/${STAMP}-n0-1-a.pdf`,
      `/apps/deals/uploads/${STAMP}-n0-2-b.pdf`,
    ]);
  });

  test("an upload failure stops before the chain and keeps the pending file", async () => {
    const { upload } = fakeUploader(["big.pdf"]);
    const result = await resolveFileFields({
      fields: [contract],
      read: () => undefined,
      pending: { contract: [new File(["x"], "big.pdf")] },
      upload,
      now: NOW,
      nonce: "n0",
    });
    expect(result).toEqual({
      ok: false,
      error: "Could not upload big.pdf: Larger than the agent-fs upload limit",
      writes: {},
    });
  });

  test("a field that uploaded before a later failure keeps its stored path", async () => {
    const { upload } = fakeUploader(["b.pdf"]);
    const result = await resolveFileFields({
      fields: [contract, { ...contract, name: "annex", label: "Annex" }],
      read: () => undefined,
      pending: { contract: [new File(["x"], "a.pdf")], annex: [new File(["y"], "b.pdf")] },
      upload,
      now: NOW,
      nonce: "n0",
    });
    expect(result.ok).toBe(false);
    expect(result.writes).toEqual({ contract: `/apps/deals/uploads/${STAMP}-n0-1-a.pdf` });
  });

  // Create-only, like agent-fs `putRaw`: a second write to a path is a 409.
  function createOnlyDrive() {
    const stored = new Set<string>();
    const upload = async (path: string) => {
      if (stored.has(path)) throw new Error("409 Conflict: file already exists");
      stored.add(path);
      return path;
    };
    return { stored, upload };
  }

  test("two fields, same folder, same file name: distinct paths, no 409", async () => {
    const drive = createOnlyDrive();
    const annex: FormField = { ...contract, name: "annex", label: "Annex" };
    const result = await resolveFileFields({
      fields: [contract, annex],
      read: () => undefined,
      pending: { contract: [new File(["a"], "scan.pdf")], annex: [new File(["b"], "scan.pdf")] },
      upload: drive.upload,
      now: NOW,
    });
    expect(result.ok).toBe(true);
    expect(drive.stored.size).toBe(2);
    expect(result.ok && result.values.contract).not.toBe(result.ok && result.values.annex);
  });
});

// ─── FormFileField ──────────────────────────────────────────────────────────

// `./files` reads agent-fs; stand in a connected gate and a one-row browser.
const browsed: { path: string; mode?: string }[] = [];
let connected = true;
mock.module("./files", () => ({
  AgentFsGate: ({ children }: { children: (drive: object) => ReactNode }) =>
    connected ? (
      children({ orgId: "org-1", driveId: "drive-1" })
    ) : (
      <div data-testid="connect-card" />
    ),
  FilesView: ({
    props,
    onSelect,
  }: {
    props: { path: string; mode?: string };
    onSelect: (row: { path: string; type: string }) => void;
  }) => {
    browsed.push({ path: props.path, mode: props.mode });
    return (
      <div>
        <button
          type="button"
          data-testid="pick-dir"
          onClick={() => onSelect({ path: "/apps/deals/sub/", type: "directory" })}
        >
          sub
        </button>
        <button
          type="button"
          data-testid="pick-file"
          onClick={() => onSelect({ path: "/apps/deals/existing.pdf", type: "file" })}
        >
          existing.pdf
        </button>
      </div>
    );
  },
}));
mock.module("@/contexts/agent-fs-context", () => ({ useOptionalAgentFs: () => null }));
mock.module("@/lib/agent-fs/query", () => ({ agentFsKey: (...parts: unknown[]) => parts }));
mock.module("@/components/comb/file-icon", () => ({ FileKindIcon: () => <span /> }));
mock.module("@/components/ui/button", () => require("../../components/ui/button"));
mock.module("@/components/ui/dialog", () => require("../../components/ui/dialog"));
mock.module("@/lib/format-bytes", () => require("../format-bytes"));
mock.module("@/lib/utils", () => require("../utils"));

beforeEach(() => {
  document.body.innerHTML = "";
  browsed.length = 0;
  connected = true;
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});
