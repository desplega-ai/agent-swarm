import { useEffect } from "react";
import { useMediaQuery } from "./use-media-query";

const stop = (event: Event) => event.preventDefault();

/**
 * While the page is open, a phone holds it still like an app: no zoom from a pinch, a double tap or
 * the focus of a field, and no pull past its end (`.phone-app`). The text size of the browser and
 * of the system still work.
 */
export function usePhoneApp() {
  const phone = useMediaQuery("(max-width: 767px) and (pointer: coarse)");
  useEffect(() => {
    if (!phone) return;
    const root = document.documentElement;
    const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    const before = viewport?.content ?? "";
    root.classList.add("phone-app");
    if (viewport) viewport.content = `${before}, maximum-scale=1, user-scalable=no`;
    // Safari ignores these values for a pinch, and `touch-action` on the page too.
    document.addEventListener("gesturestart", stop);
    return () => {
      root.classList.remove("phone-app");
      if (viewport) viewport.content = before;
      document.removeEventListener("gesturestart", stop);
    };
  }, [phone]);
}
