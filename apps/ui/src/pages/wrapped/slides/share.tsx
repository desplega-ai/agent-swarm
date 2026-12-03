import { Copy, Download, RotateCcw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { SfxName } from "../audio";
import { canCopyImage, copyPng, downloadBlob, RECEIPT_H, RECEIPT_W, receiptPng } from "../export";
import { Reveal } from "../parts";
import { Receipt } from "../receipt";
import type { PersonWrapped, SwarmWrapped } from "../types";

/** The preview fills the stage's content width. */
const PREVIEW_W = 364;
const PREVIEW_SCALE = PREVIEW_W / RECEIPT_W;

function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex h-9 items-center justify-center gap-2 rounded-lg border bg-surface px-3">
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
      <Label htmlFor={id} className="text-[13px] font-normal">
        {label}
      </Label>
    </div>
  );
}

/**
 * The last slide: the share card, scaled into the stage, prints its receipt
 * (with the print sound, then the fanfare). Under it the privacy switches and
 * the export. "Hide cost" starts on, so a quick share carries no dollar figure.
 */
export function ShareSlide({
  swarm,
  person,
  sfx,
  onReplay,
}: {
  swarm: SwarmWrapped;
  person: PersonWrapped | null;
  sfx: (name: SfxName) => void;
  onReplay: () => void;
}) {
  const [hideCost, setHideCost] = useState(true);
  const [hideNames, setHideNames] = useState(false);
  const [busy, setBusy] = useState<"download" | "copy" | null>(null);
  const receiptRef = useRef<HTMLDivElement>(null);
  const sfxRef = useRef(sfx);
  sfxRef.current = sfx;
  const canCopy = canCopyImage();

  const fanfare = useRef<number | undefined>(undefined);
  const onPrinted = () => {
    // The paper tears off, then the fanfare.
    fanfare.current = window.setTimeout(() => sfxRef.current("fanfare"), 280);
  };
  useEffect(() => () => window.clearTimeout(fanfare.current), []);

  const year = swarm.window.year;
  const fileName = `swarm-wrapped-${year}${person && !hideNames ? `-${slug(person.name)}` : ""}.png`;

  async function onDownload() {
    const node = receiptRef.current;
    if (!node) return;
    setBusy("download");
    try {
      downloadBlob(await receiptPng(node), fileName);
      toast.success(`Saved ${fileName}`);
    } catch {
      toast.error("Could not make the image. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function onCopy() {
    const node = receiptRef.current;
    if (!node) return;
    setBusy("copy");
    try {
      await copyPng(receiptPng(node));
      toast.success("Receipt copied");
    } catch {
      toast.error("Could not copy the image. Download it instead.");
    } finally {
      setBusy(null);
    }
  }

  return (
    // The receipt, its controls and "Watch again" are one group, centered in
    // the slide: no band of dead space above the last button.
    <div className="flex min-h-0 flex-1 flex-col justify-center">
      <Reveal delay={60}>
        <div
          data-no-tap
          role="img"
          aria-label="Your Swarm Wrapped receipt"
          className="overflow-hidden rounded-2xl ring-1 ring-border"
          style={{ width: PREVIEW_W, height: RECEIPT_H * PREVIEW_SCALE }}
        >
          <div
            className="origin-top-left"
            style={{ width: RECEIPT_W, height: RECEIPT_H, transform: `scale(${PREVIEW_SCALE})` }}
          >
            <Receipt
              ref={receiptRef}
              swarm={swarm}
              person={person}
              hideCost={hideCost}
              hideNames={hideNames}
              print
              onPrintStart={() => sfxRef.current("print")}
              onPrinted={onPrinted}
            />
          </div>
        </div>
      </Reveal>
      <Reveal delay={260} className="mt-4">
        <div data-no-tap className="flex flex-col gap-2.5">
          <div className="grid grid-cols-2 gap-2.5">
            <Toggle label="Hide cost" checked={hideCost} onChange={setHideCost} />
            <Toggle label="Hide names" checked={hideNames} onChange={setHideNames} />
          </div>
          <div className="flex gap-2.5">
            <Button
              onClick={onDownload}
              disabled={busy !== null}
              status={busy === "download" ? "loading" : "idle"}
              className="h-11 flex-1 rounded-xl"
            >
              <Download />
              Download PNG
            </Button>
            {canCopy ? (
              <Button
                variant="outline"
                onClick={onCopy}
                disabled={busy !== null}
                status={busy === "copy" ? "loading" : "idle"}
                className="h-11 rounded-xl"
              >
                <Copy />
                Copy image
              </Button>
            ) : null}
          </div>
        </div>
      </Reveal>
      <Reveal delay={360} className="mt-2 flex justify-center">
        <Button variant="ghost" size="sm" onClick={onReplay} className="font-mono text-xs">
          <RotateCcw />
          Watch again
        </Button>
      </Reveal>
    </div>
  );
}
