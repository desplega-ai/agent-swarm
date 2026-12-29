import {
  compileTypecheck,
  type ScriptTypecheckResult,
  type TypecheckJob,
} from "./typecheck-compile";

declare const self: Worker;

export type TypecheckWorkerRequest = { id: number; job: TypecheckJob };
export type TypecheckWorkerMessage =
  | { type: "ready" }
  | { type: "result"; id: number; result: ScriptTypecheckResult }
  | { type: "error"; id: number; message: string };

self.onmessage = (event: MessageEvent<TypecheckWorkerRequest>) => {
  const { id, job } = event.data;
  try {
    postMessage({
      type: "result",
      id,
      result: compileTypecheck(job),
    } satisfies TypecheckWorkerMessage);
  } catch (error) {
    postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    } satisfies TypecheckWorkerMessage);
  }
};

postMessage({ type: "ready" } satisfies TypecheckWorkerMessage);
