"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  renderTextWithEmoji,
  type MastodonEmoji,
  type MastodonMention,
} from "@/lib/mastodon-emoji";

export function SpoilerText({
  emojis,
  mentions,
  onNavigate,
  text,
}: {
  emojis?: MastodonEmoji[] | null;
  mentions?: MastodonMention[] | null;
  onNavigate?: (href: string) => void;
  text: string;
}) {
  const parts = parseSpoilerText(text);

  if (parts.length === 0) {
    return null;
  }

  return (
    <>
      {parts.map((part, index) =>
        part.type === "spoiler" ? (
          <Spoiler key={index}>
            {renderTextWithEmoji(part.text, emojis, mentions, onNavigate)}
          </Spoiler>
        ) : (
          <span key={index}>
            {renderTextWithEmoji(part.text, emojis, mentions, onNavigate)}
          </span>
        ),
      )}
    </>
  );
}

type SpoilerPhase = "hidden" | "dissolving" | "revealed";

type TileParticle = {
  alpha: number;
  dx: number;
  dy: number;
  period: number;
  phase: number;
  scale: number;
  size: number;
  x: number;
  y: number;
};

type SparkParticle = {
  blinkPeriod: number;
  blinkPhase: number;
  dx: number;
  dy: number;
  period: number;
  phase: number;
  radius: number;
  x: number;
  y: number;
};

type CanvasInstance = {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  dissolveStart: number | null;
  height: number;
  host: HTMLElement;
  onDissolveEnd: () => void;
  scale: number;
  sparks: SparkParticle[];
  tiles: TileParticle[];
  visible: boolean;
  width: number;
};

const DISSOLVE_DURATION_MS = 420;
const FRAME_INTERVAL_MS = 33; // ~30fps cap to keep iOS Safari GPU usage low
const MAX_BACKING_DIM = 512;

const rand = (min: number, max: number) => Math.random() * (max - min) + min;

const instancesByHost = new WeakMap<Element, CanvasInstance>();
const animatingInstances = new Set<CanvasInstance>();
let sharedObserver: IntersectionObserver | null = null;
let sharedFrameId: number | null = null;
let lastFrameTime = 0;
let visibilityListenerAttached = false;

function prefersReducedMotion() {
  if (typeof window === "undefined") {
    return false;
  }

  return (
    document.documentElement.dataset.motion === "reduced" ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function isDarkTheme() {
  return (
    typeof document !== "undefined" &&
    document.documentElement.dataset.theme === "dark"
  );
}

function releaseBackingStore(instance: CanvasInstance) {
  if (instance.canvas.width !== 0 || instance.canvas.height !== 0) {
    instance.canvas.width = 0;
    instance.canvas.height = 0;
  }

  instance.ctx = null;
  instance.width = 0;
  instance.height = 0;
}

function ensureBackingStore(instance: CanvasInstance): boolean {
  const rect = instance.host.getBoundingClientRect();
  const cssW = Math.ceil(rect.width);
  const cssH = Math.ceil(rect.height);

  if (cssW <= 0 || cssH <= 0) {
    return false;
  }

  // Keep backing resolution at <= 1x CSS pixels and capped at MAX_BACKING_DIM
  // so long multi-line spoilers cannot exhaust iOS Safari's GPU memory budget.
  const scale = Math.min(1, MAX_BACKING_DIM / Math.max(cssW, cssH));
  const backingW = Math.max(1, Math.round(cssW * scale));
  const backingH = Math.max(1, Math.round(cssH * scale));

  if (
    instance.canvas.width !== backingW ||
    instance.canvas.height !== backingH ||
    !instance.ctx
  ) {
    instance.canvas.width = backingW;
    instance.canvas.height = backingH;
    instance.ctx = instance.canvas.getContext("2d");
    instance.width = cssW;
    instance.height = cssH;
    instance.scale = scale;

    if (instance.tiles.length === 0 && instance.sparks.length === 0) {
      populateParticles(instance, cssW, cssH);
    }
  }

  return Boolean(instance.ctx);
}

function populateParticles(
  instance: CanvasInstance,
  width: number,
  height: number,
) {
  const area = Math.max(1, width * height);
  const tileCount = Math.min(72, Math.max(24, Math.floor(area / 65)));
  const sparkCount = Math.min(28, Math.max(10, Math.floor(area / 180)));

  const tiles: TileParticle[] = [];
  for (let i = 0; i < tileCount; i++) {
    tiles.push({
      alpha: rand(0.16, 0.56),
      dx: rand(-10, 10),
      dy: rand(-7, 7),
      period: rand(1200, 3600),
      phase: rand(0, Math.PI * 2),
      scale: rand(0.7, 1.45),
      size: rand(4, 11),
      x: rand(0, 1),
      y: rand(0, 1),
    });
  }

  const sparks: SparkParticle[] = [];
  for (let i = 0; i < sparkCount; i++) {
    sparks.push({
      blinkPeriod: rand(450, 1200),
      blinkPhase: rand(0, Math.PI * 2),
      dx: rand(-18, 18),
      dy: rand(-12, 12),
      period: rand(2400, 6000),
      phase: rand(0, 1),
      radius: rand(1.1, 2.5),
      x: rand(0, 1),
      y: rand(0, 1),
    });
  }

  instance.tiles = tiles;
  instance.sparks = sparks;
}

function drawFrame(instance: CanvasInstance, now: number, dark: boolean) {
  if (!ensureBackingStore(instance) || !instance.ctx) {
    return;
  }

  const ctx = instance.ctx;
  const w = instance.width;
  const h = instance.height;
  const dissolveProgress =
    instance.dissolveStart === null
      ? 0
      : Math.min(1, (now - instance.dissolveStart) / DISSOLVE_DURATION_MS);
  const easeOut = 1 - Math.pow(1 - dissolveProgress, 3);
  const fade = 1 - easeOut;

  ctx.setTransform(instance.scale, 0, 0, instance.scale, 0, 0);
  ctx.clearRect(0, 0, w, h);

  if (fade <= 0.005) {
    return;
  }

  const rgb = dark ? "255,255,255" : "0,0,0";

  for (let i = 0; i < instance.tiles.length; i++) {
    const t = instance.tiles[i];
    const wave =
      0.5 - 0.5 * Math.cos((now / t.period) * Math.PI + t.phase);
    const x = t.x * w + t.dx * (wave + easeOut * 1.2);
    const y = t.y * h + t.dy * (wave + easeOut * 1.2);
    const size = t.size * t.scale * (1 + wave * 0.25) * fade;

    if (size < 0.4) {
      continue;
    }

    const opacity = t.alpha * (0.35 + wave * 0.6) * fade;
    ctx.fillStyle = `rgba(${rgb},${opacity.toFixed(3)})`;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(wave * 0.21);
    ctx.fillRect(-size / 2, -size / 2, size, size);
    ctx.restore();
  }

  for (let i = 0; i < instance.sparks.length; i++) {
    const s = instance.sparks[i];
    const drift = ((now / s.period + s.phase) % 1 + 1) % 1;
    const blink =
      0.5 - 0.5 * Math.cos((now / s.blinkPeriod) * Math.PI + s.blinkPhase);
    const x = s.x * w + s.dx * (drift + easeOut * 1.2);
    const y = s.y * h + s.dy * (drift + easeOut * 1.2);
    const r = s.radius * fade;

    if (r < 0.3) {
      continue;
    }

    const alpha = (0.15 + blink * 0.85) * fade;

    // Soft halo drawn with a translucent circle instead of ctx.shadowBlur
    ctx.fillStyle = `rgba(${rgb},${(alpha * (dark ? 0.28 : 0.2)).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(x, y, r * 2.6, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = `rgba(${rgb},${(alpha * 0.88).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

function tick(now: number) {
  sharedFrameId = null;

  if (typeof document !== "undefined" && document.hidden) {
    return;
  }

  if (animatingInstances.size === 0) {
    return;
  }

  if (now - lastFrameTime >= FRAME_INTERVAL_MS) {
    lastFrameTime = now;
    const dark = isDarkTheme();
    const finished: CanvasInstance[] = [];

    animatingInstances.forEach((instance) => {
      drawFrame(instance, now, dark);

      if (
        instance.dissolveStart !== null &&
        now - instance.dissolveStart >= DISSOLVE_DURATION_MS
      ) {
        finished.push(instance);
      }
    });

    for (const instance of finished) {
      animatingInstances.delete(instance);
      releaseBackingStore(instance);
      instance.onDissolveEnd();
    }
  }

  if (animatingInstances.size > 0) {
    sharedFrameId = window.requestAnimationFrame(tick);
  }
}

function ensureSchedulerRunning() {
  if (
    sharedFrameId === null &&
    animatingInstances.size > 0 &&
    typeof window !== "undefined" &&
    !document.hidden
  ) {
    sharedFrameId = window.requestAnimationFrame(tick);
  }
}

function attachVisibilityListener() {
  if (visibilityListenerAttached || typeof document === "undefined") {
    return;
  }

  visibilityListenerAttached = true;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (sharedFrameId !== null) {
        window.cancelAnimationFrame(sharedFrameId);
        sharedFrameId = null;
      }
    } else if (animatingInstances.size > 0) {
      lastFrameTime = 0;
      ensureSchedulerRunning();
    }
  });
}

function getSharedObserver(): IntersectionObserver | null {
  if (typeof window === "undefined" || !("IntersectionObserver" in window)) {
    return null;
  }

  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        const reduced = prefersReducedMotion();
        const dark = isDarkTheme();
        const now = performance.now();

        for (const entry of entries) {
          const instance = instancesByHost.get(entry.target);
          if (!instance) {
            continue;
          }

          instance.visible = entry.isIntersecting;

          if (entry.isIntersecting) {
            if (reduced && instance.dissolveStart === null) {
              drawFrame(instance, now, dark);
            } else {
              animatingInstances.add(instance);
              ensureSchedulerRunning();
            }
          } else if (instance.dissolveStart === null) {
            // Release off-screen GPU backing store immediately on scroll-out.
            animatingInstances.delete(instance);
            releaseBackingStore(instance);
          }
        }
      },
      { rootMargin: "120px 0px" },
    );
  }

  return sharedObserver;
}

function Spoiler({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<SpoilerPhase>("hidden");
  const hostRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const instanceRef = useRef<CanvasInstance | null>(null);

  useEffect(() => {
    if (phase === "revealed") {
      return;
    }

    const host = hostRef.current;
    const canvas = canvasRef.current;

    if (!host || !canvas) {
      return;
    }

    attachVisibilityListener();

    const instance: CanvasInstance = {
      canvas,
      ctx: null,
      dissolveStart: null,
      height: 0,
      host,
      onDissolveEnd: () => setPhase("revealed"),
      scale: 1,
      sparks: [],
      tiles: [],
      visible: false,
      width: 0,
    };

    instanceRef.current = instance;
    instancesByHost.set(host, instance);

    const observer = getSharedObserver();
    if (observer) {
      observer.observe(host);
    } else {
      instance.visible = true;
      if (prefersReducedMotion()) {
        drawFrame(instance, performance.now(), isDarkTheme());
      } else {
        animatingInstances.add(instance);
        ensureSchedulerRunning();
      }
    }

    return () => {
      if (observer) {
        observer.unobserve(host);
      }

      instancesByHost.delete(host);
      animatingInstances.delete(instance);
      releaseBackingStore(instance);

      if (instanceRef.current === instance) {
        instanceRef.current = null;
      }
    };
    // Only mount/unmount the canvas lifecycle once until phase reaches "revealed".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase === "revealed"]);

  function reveal() {
    if (phase !== "hidden") {
      return;
    }

    const instance = instanceRef.current;
    if (!instance || !instance.visible || prefersReducedMotion()) {
      setPhase("revealed");
      return;
    }

    instance.dissolveStart = performance.now();
    animatingInstances.add(instance);
    ensureSchedulerRunning();
    setPhase("dissolving");
  }

  const isHidden = phase === "hidden";

  return (
    <span
      aria-label={isHidden ? "点击显示隐藏文字" : "隐藏文字已显示"}
      className="spoiler"
      data-hidden={String(isHidden)}
      onClick={reveal}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          reveal();
        }
      }}
      ref={hostRef}
      role="button"
      tabIndex={0}
    >
      <span className="spoiler__text">{children}</span>
      {phase !== "revealed" ? (
        <span aria-hidden="true" className="spoiler__veil">
          <canvas className="spoiler__canvas" ref={canvasRef} />
        </span>
      ) : null}
    </span>
  );
}

function parseSpoilerText(text: string) {
  const parts: Array<{ text: string; type: "normal" | "spoiler" }> = [];
  const regex = />!([^!]+)!</g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push({
        text: text.slice(lastIndex, match.index),
        type: "normal",
      });
    }

    parts.push({ text: match[1], type: "spoiler" });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    parts.push({ text: text.slice(lastIndex), type: "normal" });
  }

  return parts;
}
