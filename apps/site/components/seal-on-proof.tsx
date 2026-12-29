"use client";

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import styles from "./seal.module.css";

// Seal on Proof: "the WORM lock engaging."
//
// SealOnProof wraps a ProofChips row. On first scroll into view it stamps `data-sealed`, and the
// module CSS draws each chip's check glyph with a small stagger while the chip settles. The content
// is never hidden before that: the animation is layered onto chips that are already visible.
//
// With reduced motion the module CSS renders the glyphs complete, with no animation.

export function SealOnProof({
  children,
  className,
  style,
}: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [sealed, setSealed] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setSealed(true);
      return;
    }
    const obs = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setSealed(true);
          obs.disconnect();
        }
      },
      { rootMargin: "0px 0px -10% 0px", threshold: 0.1 },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const cls = className ? `${styles.seal} ${className}` : styles.seal;
  return (
    <div
      ref={ref}
      className={cls}
      style={style}
      data-sealed={sealed ? "" : undefined}
    >
      {children}
    </div>
  );
}
