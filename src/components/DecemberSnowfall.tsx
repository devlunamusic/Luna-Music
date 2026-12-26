import { useEffect, useRef } from 'react';

type FlakeKind = 'dust' | 'bokeh' | 'crystal';

interface Snowflake {
  kind: FlakeKind;
  x: number;
  y: number;
  radius: number;
  speedY: number;
  driftX: number;
  swayAmp: number;
  swayFreq: number;
  phase: number;
  angle: number;
  rotSpeed: number;
  alpha: number;
}

function drawCrystal(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  angle: number,
  alpha: number
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.strokeStyle = `rgba(232, 244, 255, ${alpha.toFixed(3)})`;
  ctx.lineWidth = Math.max(0.65, radius * 0.16);
  ctx.lineCap = 'round';

  const branchPos = radius * 0.56;
  const branchLen = radius * 0.34;

  ctx.beginPath();
  for (let arm = 0; arm < 6; arm++) {
    const theta = (arm * Math.PI) / 3;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);

    // Main spoke
    ctx.moveTo(0, 0);
    ctx.lineTo(cos * radius, sin * radius);

    // Side crystalline barbs
    const bx = cos * branchPos;
    const by = sin * branchPos;

    const leftAngle = theta - Math.PI / 4;
    ctx.moveTo(bx, by);
    ctx.lineTo(bx + Math.cos(leftAngle) * branchLen, by + Math.sin(leftAngle) * branchLen);

    const rightAngle = theta + Math.PI / 4;
    ctx.moveTo(bx, by);
    ctx.lineTo(bx + Math.cos(rightAngle) * branchLen, by + Math.sin(rightAngle) * branchLen);
  }
  ctx.stroke();

  // Subtle center glint
  ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(1, alpha * 1.15).toFixed(3)})`;
  ctx.beginPath();
  ctx.arc(0, 0, Math.max(0.6, radius * 0.18), 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

export function DecemberSnowfall({ paused = false }: { paused?: boolean }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = hostRef.current;
    if (!canvas || !host) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const motionQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let flakes: Snowflake[] = [];
    let rafId: number | null = null;
    let lastTime = 0;

    const createFlake = (randomY: boolean): Snowflake => {
      const roll = Math.random();
      const kind: FlakeKind = roll < 0.48 ? 'dust' : roll < 0.82 ? 'bokeh' : 'crystal';

      if (kind === 'crystal') {
        const radius = 3.2 + Math.random() * 2.2;
        return {
          kind,
          x: Math.random() * Math.max(width, 1),
          y: randomY ? Math.random() * Math.max(height, 1) : -radius * 2 - Math.random() * 28,
          radius,
          speedY: 16 + Math.random() * 11,
          driftX: (Math.random() - 0.5) * 7,
          swayAmp: 8 + Math.random() * 12,
          swayFreq: 0.4 + Math.random() * 0.45,
          phase: Math.random() * Math.PI * 2,
          angle: Math.random() * Math.PI * 2,
          rotSpeed: (Math.random() - 0.5) * 0.48,
          alpha: 0.14 + Math.random() * 0.15,
        };
      }

      if (kind === 'bokeh') {
        const radius = 1.6 + Math.random() * 1.4;
        return {
          kind,
          x: Math.random() * Math.max(width, 1),
          y: randomY ? Math.random() * Math.max(height, 1) : -radius * 2 - Math.random() * 24,
          radius,
          speedY: 19 + Math.random() * 14,
          driftX: (Math.random() - 0.5) * 8,
          swayAmp: 7 + Math.random() * 11,
          swayFreq: 0.48 + Math.random() * 0.55,
          phase: Math.random() * Math.PI * 2,
          angle: 0,
          rotSpeed: 0,
          alpha: 0.18 + Math.random() * 0.24,
        };
      }

      const radius = 0.7 + Math.random() * 0.65;
      return {
        kind,
        x: Math.random() * Math.max(width, 1),
        y: randomY ? Math.random() * Math.max(height, 1) : -radius * 2 - Math.random() * 20,
        radius,
        speedY: 11 + Math.random() * 9,
        driftX: (Math.random() - 0.5) * 4,
        swayAmp: 4 + Math.random() * 7,
        swayFreq: 0.35 + Math.random() * 0.5,
        phase: Math.random() * Math.PI * 2,
        angle: 0,
        rotSpeed: 0,
        alpha: 0.1 + Math.random() * 0.15,
      };
    };

    const syncSize = () => {
      const rect = canvas.getBoundingClientRect();
      const nextW = Math.max(1, Math.floor(rect.width));
      const nextH = Math.max(1, Math.floor(rect.height));
      const nextDpr = 1;

      if (nextW === width && nextH === height && nextDpr === dpr) return;

      const prevW = width || nextW;
      const prevH = height || nextH;
      width = nextW;
      height = nextH;
      dpr = nextDpr;

      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const targetCount = Math.max(10, Math.min(20, Math.round((width * height) / 48000)));
      if (flakes.length === 0) {
        flakes = Array.from({ length: targetCount }, () => createFlake(true));
      } else {
        const scaleX = width / prevW;
        const scaleY = height / prevH;
        for (const f of flakes) {
          f.x *= scaleX;
          f.y *= scaleY;
        }
        while (flakes.length < targetCount) flakes.push(createFlake(true));
        if (flakes.length > targetCount) flakes.length = targetCount;
      }
    };

    const clearCanvas = () => {
      ctx.clearRect(0, 0, width, height);
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const tick = (now: number) => {
      if (document.hidden || pausedRef.current || motionQuery?.matches) {
        rafId = null;
        return;
      }

      if (lastTime > 0 && now - lastTime < 42) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      const dt = lastTime > 0 ? Math.min(0.08, (now - lastTime) / 1000) : 0.042;
      lastTime = now;
      const timeSec = now / 1000;
      const windSwell = Math.sin(timeSec * 0.22) * 3.5;

      ctx.clearRect(0, 0, width, height);

      const fadeBottomStart = height * 0.76;
      const fadeBottomSpan = Math.max(1, height - fadeBottomStart);

      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        f.y += f.speedY * dt;
        f.x +=
          (f.driftX + windSwell) * dt +
          Math.cos(timeSec * f.swayFreq + f.phase) * f.swayAmp * dt;
        if (f.rotSpeed !== 0) {
          f.angle += f.rotSpeed * dt;
        }

        if (f.y > height + f.radius * 2 + 6) {
          flakes[i] = createFlake(false);
          continue;
        }
        if (f.x < -12) f.x = width + 12;
        else if (f.x > width + 12) f.x = -12;

        let edgeAlpha = 1;
        if (f.y < 28) {
          edgeAlpha = Math.max(0, f.y / 28);
        } else if (f.y > fadeBottomStart) {
          edgeAlpha = Math.max(0, 1 - (f.y - fadeBottomStart) / fadeBottomSpan);
        }

        const alpha = f.alpha * edgeAlpha;
        if (alpha <= 0.01) continue;

        if (f.kind === 'crystal') {
          drawCrystal(ctx, f.x, f.y, f.radius, f.angle, alpha);
        } else if (f.kind === 'bokeh') {
          const glowRadius = f.radius * 2.1;
          ctx.beginPath();
          ctx.arc(f.x, f.y, glowRadius, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(226, 240, 255, ${(alpha * 0.28).toFixed(3)})`;
          ctx.fill();
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.radius * 0.95, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(244, 249, 255, ${(alpha * 0.85).toFixed(3)})`;
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.radius, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(238, 246, 255, ${alpha.toFixed(3)})`;
          ctx.fill();
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (motionQuery?.matches) {
        stopLoop();
        clearCanvas();
        return;
      }
      if (document.hidden || pausedRef.current || rafId !== null) return;
      lastTime = 0;
      rafId = window.requestAnimationFrame(tick);
    };

    syncSize();
    startLoop();

    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            syncSize();
          })
        : null;
    observer?.observe(host);

    const onVisibility = () => {
      if (document.hidden || pausedRef.current) {
        stopLoop();
      } else {
        startLoop();
      }
    };

    const onWindowBlur = () => stopLoop();
    const onWindowFocus = () => startLoop();

    const onMotionChange = () => {
      if (motionQuery?.matches) {
        stopLoop();
        clearCanvas();
      } else {
        startLoop();
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
    motionQuery?.addEventListener('change', onMotionChange);

    return () => {
      stopLoop();
      observer?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      motionQuery?.removeEventListener('change', onMotionChange);
    };
  }, [paused]);

  return (
    <div
      ref={hostRef}
      aria-hidden="true"
      className="pointer-events-none sticky top-0 inset-x-0 h-0 z-[2] overflow-visible motion-reduce:hidden"
    >
      <canvas
        ref={canvasRef}
        className="w-full h-[calc(100vh-140px)] min-h-[320px] block pointer-events-none"
      />
    </div>
  );
}
