"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { LogoLoader } from "./logo-loader";
import { AppLoader } from "./motion";
import { ProductMark } from "./product-mark";

const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;
let left = -Infinity;

/** A page inside the app while it loads. When one wait follows another, the logo goes on as if it had never left. */
export function PageLoader({ label }: { label: string }) {
  const box = useRef<HTMLDivElement>(null);
  useBeforePaint(() => {
    const place = box.current!;
    if (performance.now() - left < 250) place.style.animation = "none";
    // Every beat counts from the same moment.
    for (const motion of place.getAnimations({ subtree: true })) if (motion.effect && (motion.effect as KeyframeEffect).target !== place) motion.startTime = 0;
    return () => { left = performance.now(); };
  }, []);
  return <div ref={box} data-page-loader="" className="grid place-items-center"><LogoLoader mark={<ProductMark />} label={label} /></div>;
}

/** A page for guests that opens, with the host's logo where there is one. */
export const PublicLoader = ({ label, logo }: { label: string; logo?: string | null }) =>
  <AppLoader label={label} mark={logo ? <img src={logo} alt="" /> : <ProductMark />} />;
