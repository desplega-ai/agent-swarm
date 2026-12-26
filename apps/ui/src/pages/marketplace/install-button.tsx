import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";

/** The main install action of an extension. */
export function InstallButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return (
    <Button type="button" className={className} onClick={onClick}>
      <Download />
      Install
    </Button>
  );
}
