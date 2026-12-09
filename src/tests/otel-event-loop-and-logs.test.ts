import { afterEach, describe, expect, mock, test } from "bun:test";
import { type LogRecord, logs, SeverityNumber } from "@opentelemetry/api";
import { installConsoleLogBridge, uninstallConsoleLogBridge } from "../otel-impl";

describe("console log bridge", () => {
  const emitted: LogRecord[] = [];
  const emit = mock((record: LogRecord) => {
    emitted.push(record);
  });

  afterEach(() => {
    uninstallConsoleLogBridge();
    logs.disable();
    emitted.length = 0;
    emit.mockClear();
  });

  test("mirrors console lines as scrubbed log records and still writes to the console", () => {
    logs.setGlobalLoggerProvider({ getLogger: () => ({ emit }) });
    const originalWarn = console.warn;
    const printed: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      printed.push(args);
    };
    try {
      installConsoleLogBridge();
      const secret = `sk-ant-api03-${"a".repeat(90)}`;
      console.warn("[db-client] slow statement %dms token=%s", 250, secret);

      expect(printed).toHaveLength(1);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.severityNumber).toBe(SeverityNumber.WARN);
      expect(emitted[0]?.severityText).toBe("WARN");
      expect(String(emitted[0]?.body)).toContain("slow statement 250ms");
      expect(String(emitted[0]?.body)).not.toContain(secret);
    } finally {
      uninstallConsoleLogBridge();
      console.warn = originalWarn;
    }
  });
});
