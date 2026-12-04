import { Copy, Download, ImageDown, ReceiptText, RotateCcw, UserRound } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { type CSSProperties, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { useUpdateUser, useUsers } from "@/api/hooks/use-users";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useOptionalAgentFs } from "@/contexts/agent-fs-context";
import { MEDIA_ICON_TYPES, uploadMediaIcon } from "@/lib/upload-media-icon";
import type { SfxName } from "../audio";
import {
  canCopyImage,
  copyPng,
  downloadBlob,
  PROFILE_SIZE,
  profilePng,
  RECEIPT_H,
  RECEIPT_W,
  receiptPng,
} from "../export";
import { mascotAvatar, mascotPng } from "../mascot-image";
import { Reveal, SWIFT } from "../parts";
import { ProfileCard } from "../profile-card";
import { Receipt } from "../receipt";
import type { PersonWrapped, SwarmWrapped } from "../types";
import { PERSONA_MASCOTS } from "./mascots";

/** The preview fills the stage's content width. */
const PREVIEW_W = 364;
const PREVIEW_SCALE = PREVIEW_W / RECEIPT_W;
const PREVIEW_H = RECEIPT_H * PREVIEW_SCALE;

/** A face of the flip card: only its front shows. */
const FACE: CSSProperties = { backfaceVisibility: "hidden", WebkitBackfaceVisibility: "hidden" };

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
 * (with the print sound). Under it the privacy switches and the export.
 * Both switches start off: nothing is hidden until the viewer asks. With a
 * persona the card flips to the square profile card, and the export takes
 * the face that shows. On the profile face the mascot alone can be saved,
 * and the viewer can make it their profile image in the dashboard.
 */
export function ShareSlide({
  swarm,
  person,
  swarmName,
  mine,
  sfx,
  onReplay,
}: {
  swarm: SwarmWrapped;
  person: PersonWrapped | null;
  swarmName: string | null;
  /** The person is the viewer: the button says "your profile". */
  mine: boolean;
  sfx: (name: SfxName) => void;
  onReplay: () => void;
}) {
  const [hideCost, setHideCost] = useState(false);
  const [hideNames, setHideNames] = useState(false);
  const [busy, setBusy] = useState<"download" | "copy" | "mascot" | "avatar" | null>(null);
  const [flipped, setFlipped] = useState(false);
  // The profile mounts on the first flip: its mascot springs in as the card turns.
  const [profileSeen, setProfileSeen] = useState(false);
  const reduced = useReducedMotion() ?? false;
  const receiptRef = useRef<HTMLDivElement>(null);
  const profileRef = useRef<HTMLDivElement>(null);
  const sfxRef = useRef(sfx);
  sfxRef.current = sfx;
  const canCopy = canCopyImage();
  const agentFs = useOptionalAgentFs();
  const updateUser = useUpdateUser();
  // From the cache only, like the avatars: the picture to go back to on "Undo".
  const { data: users } = useUsers({ enabled: false });

  const year = swarm.window.year;
  const persona = person?.persona ?? null;
  const profile = flipped && persona !== null;
  const who = person && !hideNames ? `-${slug(person.name)}` : "";
  const fileName = `swarm-wrapped-${year}${who}${profile ? "-profile" : ""}.png`;

  function flip() {
    setProfileSeen(true);
    setFlipped((current) => !current);
    sfxRef.current("tick");
  }

  /** The image of the face that shows. */
  function png(): Promise<Blob> | null {
    const node = profile ? profileRef.current : receiptRef.current;
    if (!node) return null;
    return profile ? profilePng(node) : receiptPng(node);
  }

  async function onMascot() {
    if (!persona) return;
    const name = `swarm-wrapped-${year}-${persona.id}.png`;
    setBusy("mascot");
    try {
      downloadBlob(await mascotPng(PERSONA_MASCOTS[persona.id]), name);
      toast.success(`Saved ${name}`);
    } catch {
      toast.error("Could not make the image. Try again.");
    } finally {
      setBusy(null);
    }
  }

  /** The mascot becomes the viewer's profile image: a file on agent-fs, then the user record. */
  async function onAvatar() {
    if (!person || !persona) return;
    const client = agentFs?.state === "ready" ? agentFs.client : null;
    if (!client || !agentFs?.orgId || !agentFs.driveId) {
      toast.error("Connect agent-fs in Settings first: the image is stored there.");
      return;
    }
    const id = person.userId;
    const before = users?.find((user) => user.id === id)?.avatar ?? null;
    setBusy("avatar");
    try {
      const blob = await mascotAvatar(PERSONA_MASCOTS[persona.id]);
      const file = new File([blob], `${persona.id}.${MEDIA_ICON_TYPES[blob.type] ?? "png"}`, {
        type: blob.type,
      });
      const avatar = await uploadMediaIcon(
        client,
        { orgId: agentFs.orgId, driveId: agentFs.driveId },
        `/users/${id}/avatar`,
        file,
      );
      await updateUser.mutateAsync({ id, data: { avatar } });
      toast.success("Profile image updated", {
        action: {
          label: "Undo",
          onClick: () => {
            updateUser.mutate(
              { id, data: { avatar: before } },
              { onError: () => toast.error("Could not restore the old image.") },
            );
          },
        },
      });
    } catch {
      toast.error("Could not set the profile image. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function onDownload() {
    const image = png();
    if (!image) return;
    setBusy("download");
    try {
      downloadBlob(await image, fileName);
      toast.success(`Saved ${fileName}`);
    } catch {
      toast.error("Could not make the image. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function onCopy() {
    const image = png();
    if (!image) return;
    setBusy("copy");
    try {
      await copyPng(image);
      toast.success(profile ? "Profile copied" : "Receipt copied");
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
        <div data-no-tap style={{ width: PREVIEW_W, height: PREVIEW_H, perspective: 1400 }}>
          <motion.div
            className="relative size-full"
            style={{ transformStyle: "preserve-3d" }}
            initial={false}
            animate={{ rotateY: profile ? 180 : 0 }}
            transition={reduced ? { duration: 0 } : { duration: 0.8, ease: SWIFT }}
          >
            <div
              role="img"
              aria-label="Your Swarm Wrapped receipt"
              aria-hidden={profile}
              className="absolute inset-0 overflow-hidden rounded-2xl ring-1 ring-border"
              style={FACE}
            >
              <div
                className="origin-top-left"
                style={{
                  width: RECEIPT_W,
                  height: RECEIPT_H,
                  transform: `scale(${PREVIEW_SCALE})`,
                }}
              >
                <Receipt
                  ref={receiptRef}
                  swarm={swarm}
                  person={person}
                  swarmName={swarmName}
                  hideCost={hideCost}
                  hideNames={hideNames}
                  print
                  onPrintStart={() => sfxRef.current("print")}
                />
              </div>
            </div>
            {person && persona && profileSeen ? (
              // The square sits in the middle of the receipt's frame: the layout does not move.
              <div
                aria-hidden={!profile}
                className="absolute inset-0 flex items-center"
                style={{ ...FACE, transform: "rotateY(180deg)" }}
              >
                <div
                  role="img"
                  aria-label={`${hideNames ? "The" : `${person.name}'s`} Swarm Wrapped profile`}
                  className="overflow-hidden rounded-2xl ring-1 ring-primary"
                  style={{ width: PREVIEW_W, height: PREVIEW_W }}
                >
                  <div
                    className="origin-top-left"
                    style={{
                      width: PROFILE_SIZE,
                      height: PROFILE_SIZE,
                      transform: `scale(${PREVIEW_W / PROFILE_SIZE})`,
                    }}
                  >
                    <ProfileCard
                      ref={profileRef}
                      person={person}
                      persona={persona}
                      swarmName={swarmName}
                      hideNames={hideNames}
                    />
                  </div>
                </div>
              </div>
            ) : null}
          </motion.div>
        </div>
      </Reveal>
      <Reveal delay={260} className="mt-4">
        <div data-no-tap className="flex flex-col gap-2.5">
          <div className="grid grid-cols-2 gap-2.5">
            {profile ? (
              // The profile has no cost on it: its place takes the mascot alone.
              <Button
                variant="outline"
                onClick={onMascot}
                disabled={busy !== null}
                status={busy === "mascot" ? "loading" : "idle"}
                className="h-9 rounded-lg text-[13px] font-normal"
              >
                <ImageDown />
                Mascot only
              </Button>
            ) : (
              <Toggle label="Hide cost" checked={hideCost} onChange={setHideCost} />
            )}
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
      <Reveal delay={360} className="mt-2 flex justify-center gap-1.5">
        {persona ? (
          <Button variant="outline" size="sm" onClick={flip} className="font-mono text-xs">
            {profile ? <ReceiptText /> : <UserRound />}
            {profile ? "See the receipt" : mine ? "See your profile" : "See the profile"}
          </Button>
        ) : null}
        {profile && mine ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={onAvatar}
            disabled={busy !== null}
            status={busy === "avatar" ? "loading" : "idle"}
            className="font-mono text-xs"
          >
            <UserRound />
            Use as my avatar
          </Button>
        ) : (
          <Button variant="ghost" size="sm" onClick={onReplay} className="font-mono text-xs">
            <RotateCcw />
            Watch again
          </Button>
        )}
      </Reveal>
    </div>
  );
}
