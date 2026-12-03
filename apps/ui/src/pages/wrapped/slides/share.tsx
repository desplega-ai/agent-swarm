import { Copy, Download, RotateCcw } from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { SfxName } from "../audio";
import { canCopyImage, copyPng, downloadBlob, RECEIPT_H, RECEIPT_W, receiptPng } from "../export";
import { Kicker, Reveal, SWIFT } from "../parts";
import { Receipt } from "../receipt";
import type { PersonWrapped, SwarmWrapped } from "../types";

const PREVIEW_W = 320;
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
 * The last slide: the receipt, scaled into the stage, with its privacy
 * switches and the export. "Hide cost" starts on, so a quick share carries
 * no dollar figure.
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

  useEffect(() => {
    // The receipt prints, then the fanfare.
    sfxRef.current("print");
    const timer = window.setTimeout(() => sfxRef.current("fanfare"), 900);
    return () => window.clearTimeout(timer);
  }, []);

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
    <>
      <Kicker index="Share" title="Your receipt" delay={60} />
      <Reveal delay={160} className="relative mx-auto mt-6 p-2.5">
        <div data-no-tap>
          {(
            [
              "left-0 top-0 border-t border-l",
              "right-0 top-0 border-t border-r",
              "bottom-0 left-0 border-b border-l",
              "right-0 bottom-0 border-r border-b",
            ] as const
          ).map((corner) => (
            <span
              key={corner}
              aria-hidden="true"
              className={`absolute size-3 border-foreground/35 ${corner}`}
            />
          ))}
          <span className="absolute -top-2 right-2.5 -translate-y-full font-mono text-[9.5px] tracking-[0.06em] text-muted-foreground">
            4:5 · {RECEIPT_W} x {RECEIPT_H}
          </span>
          <motion.div
            initial={{ opacity: 0, y: -28 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.7, delay: 0.2, ease: SWIFT }}
            className="overflow-hidden rounded-xl"
            style={{ width: PREVIEW_W, height: RECEIPT_H * PREVIEW_SCALE }}
            role="img"
            aria-label="Your Swarm Wrapped receipt"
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
              />
            </div>
          </motion.div>
        </div>
      </Reveal>
      <Reveal delay={320} className="mt-3 flex flex-col gap-2.5">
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
      <Reveal delay={420} className="mt-auto flex justify-center">
        <Button variant="ghost" size="sm" onClick={onReplay} className="font-mono text-xs">
          <RotateCcw />
          Watch again
        </Button>
      </Reveal>
    </>
  );
}
