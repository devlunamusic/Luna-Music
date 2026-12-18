import { useEffect, useRef } from 'react';

interface MiniplayerSkatersProps {
  isStopped: boolean;
}

interface SkaterState {
  team: 'red' | 'teal';
  baseOffset: number;
  phaseX: number;
  phaseY: number;
  speedX: number;
  speedY: number;
  x: number;
  y: number;
  alpha: number;
  dir: 1 | -1;
  entrySide: 'left' | 'right';
  entryCornerBottom: boolean;
  exitSide: 'left' | 'right';
  exitCornerBottom: boolean;
}

interface SkateTrail {
  x: number;
  y: number;
  len: number;
  alpha: number;
}

const SKATE_SPEED_PX_PER_SEC = 92;

function moveTowardAtConstantSpeed(
  x: number,
  y: number,
  tx: number,
  ty: number,
  maxStep: number
): [number, number] {
  const dx = tx - x;
  const dy = ty - y;
  const dist = Math.hypot(dx, dy);
  if (dist <= maxStep || dist < 0.001) {
    return [tx, ty];
  }
  const scale = maxStep / dist;
  return [x + dx * scale, y + dy * scale];
}

function drawGoalNet(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  facing: 'right' | 'left',
  alpha: number
) {
  if (alpha <= 0.01) return;
  const dir = facing === 'right' ? 1 : -1;
  const px = Math.round(x);
  const py = Math.round(y);

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
  ctx.fillRect(px - (dir > 0 ? 11 : 4), py + 7, 16, 4);

  ctx.fillStyle = 'rgba(225, 240, 250, 0.42)';
  if (dir > 0) {
    ctx.fillRect(px - 9, py - 10, 11, 16);
    ctx.fillStyle = 'rgba(182, 214, 236, 0.36)';
    ctx.fillRect(px - 11, py - 8, 4, 14);
  } else {
    ctx.fillRect(px - 2, py - 10, 11, 16);
    ctx.fillStyle = 'rgba(182, 214, 236, 0.36)';
    ctx.fillRect(px + 7, py - 8, 4, 14);
  }

  ctx.fillStyle = 'rgba(255, 255, 255, 0.48)';
  for (let row = -8; row <= 4; row += 3) {
    ctx.fillRect(px + (dir > 0 ? -8 : -1), py + row, 9, 1);
  }

  ctx.fillStyle = '#cf3d35';
  if (dir > 0) {
    ctx.fillRect(px + 2, py - 12, 2, 19);
    ctx.fillRect(px - 8, py - 10, 2, 16);
    ctx.fillRect(px - 8, py - 12, 12, 2);
    ctx.fillRect(px - 9, py + 6, 13, 2);
  } else {
    ctx.fillRect(px - 4, py - 12, 2, 19);
    ctx.fillRect(px + 6, py - 10, 2, 16);
    ctx.fillRect(px - 4, py - 12, 12, 2);
    ctx.fillRect(px - 4, py + 6, 13, 2);
  }

  ctx.fillStyle = '#fbc2be';
  ctx.fillRect(px + (dir > 0 ? 2 : -4), py - 12, 2, 1);

  ctx.restore();
}

function drawPixelPlayer(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  team: 'red' | 'teal',
  dir: 1 | -1,
  isGoalie: boolean,
  stridePhase: number,
  alpha: number
) {
  if (alpha <= 0.01) return;
  const px = Math.round(x);
  const py = Math.round(y);
  const jersey = team === 'red' ? '#c93f38' : '#246c6f';
  const trim = '#f5f0e8';
  const hat = team === 'red' ? '#f4efe6' : '#1b5558';
  const stride = isGoalie ? 0 : Math.round(Math.sin(stridePhase) * 1.5);

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
  ctx.fillRect(px - 4, py + 6, 9, 2);

  // Skates
  ctx.fillStyle = '#182430';
  ctx.fillRect(px - 3 + stride, py + 5, 2, 2);
  ctx.fillRect(px + 1 - stride, py + 5, 2, 2);

  // Hockey pants
  ctx.fillStyle = '#27272a';
  ctx.fillRect(px - 3, py + 1, 6, 4);

  // Torso / jersey
  ctx.fillStyle = jersey;
  ctx.fillRect(px - 3, py - 4, 6, 5);
  ctx.fillStyle = trim;
  ctx.fillRect(px - 3, py - 1, 6, 1);

  // Arm + stick
  ctx.fillStyle = jersey;
  ctx.fillRect(px + (dir > 0 ? 2 : -4), py - 3, 2, 3);

  ctx.fillStyle = '#714f32';
  ctx.fillRect(px + (dir > 0 ? 3 : -4), py - 1, 1, 6);
  ctx.fillStyle = '#d4d4d8';
  ctx.fillRect(px + (dir > 0 ? 3 : -6), py + 5, 3, 1);

  // Head
  ctx.fillStyle = '#f2c9a5';
  ctx.fillRect(px - 2, py - 7, 4, 3);

  // Knit beanie + pom
  ctx.fillStyle = hat;
  ctx.fillRect(px - 2, py - 9, 4, 2);
  ctx.fillStyle = team === 'red' ? '#c93f38' : '#f4efe6';
  ctx.fillRect(px - 1, py - 10, 2, 1);

  ctx.restore();
}

export function MiniplayerSkaters({ isStopped }: MiniplayerSkatersProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isStoppedRef = useRef(isStopped);
  isStoppedRef.current = isStopped;

  const ctrlRef = useRef<{
    onStateChange: (stopped: boolean) => void;
  } | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const motionQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let rafId: number | null = null;
    let lastTime = 0;
    let trails: SkateTrail[] = [];
    let trailTimer = 0;
    let propAlpha = isStoppedRef.current ? 1 : 0;
    let leftGoalieX = 0;
    let rightGoalieX = 0;
    let initializedPositions = false;

    const skaters: SkaterState[] = [
      {
        team: 'teal',
        baseOffset: -0.14,
        phaseX: 0.3,
        phaseY: 1.0,
        speedX: 0.44,
        speedY: 1.05,
        x: 0,
        y: 0,
        alpha: 0,
        dir: 1,
        entrySide: 'left',
        entryCornerBottom: false,
        exitSide: 'left',
        exitCornerBottom: false,
      },
      {
        team: 'red',
        baseOffset: 0.04,
        phaseX: 1.8,
        phaseY: 2.4,
        speedX: 0.52,
        speedY: 0.92,
        x: 0,
        y: 0,
        alpha: 0,
        dir: -1,
        entrySide: 'right',
        entryCornerBottom: true,
        exitSide: 'right',
        exitCornerBottom: true,
      },
      {
        team: 'red',
        baseOffset: -0.04,
        phaseX: 3.3,
        phaseY: 0.5,
        speedX: 0.39,
        speedY: 1.18,
        x: 0,
        y: 0,
        alpha: 0,
        dir: 1,
        entrySide: 'left',
        entryCornerBottom: true,
        exitSide: 'left',
        exitCornerBottom: true,
      },
      {
        team: 'teal',
        baseOffset: 0.14,
        phaseX: 4.7,
        phaseY: 2.0,
        speedX: 0.57,
        speedY: 0.85,
        x: 0,
        y: 0,
        alpha: 0,
        dir: -1,
        entrySide: 'right',
        entryCornerBottom: false,
        exitSide: 'right',
        exitCornerBottom: false,
      },
    ];

    const getCornerCoords = (side: 'left' | 'right', bottom: boolean): [number, number] => [
      side === 'left' ? -12 : width + 12,
      bottom ? Math.max(16, height - 14) : 14,
    ];

    const placeSkatersAtCorners = () => {
      for (const s of skaters) {
        const [cx, cy] = getCornerCoords(s.entrySide, s.entryCornerBottom);
        s.x = cx;
        s.y = cy;
        s.alpha = 0;
        s.dir = s.entrySide === 'left' ? 1 : -1;
      }
      leftGoalieX = -10;
      rightGoalieX = width + 10;
      initializedPositions = true;
    };

    const syncSize = () => {
      const rect = host.getBoundingClientRect();
      const nextW = Math.max(1, Math.floor(rect.width));
      const nextH = Math.max(1, Math.floor(rect.height));
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
      if (nextW === width && nextH === height && nextDpr === dpr) return;

      width = nextW;
      height = nextH;
      dpr = nextDpr;

      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingEnabled = false;

      if (!initializedPositions) {
        placeSkatersAtCorners();
      }
    };

    const drawFrame = (timeSec: number, dt: number, animate: boolean) => {
      ctx.clearRect(0, 0, width, height);

      const stopped = isStoppedRef.current;
      const stepPx = SKATE_SPEED_PX_PER_SEC * dt;

      const leftGoalX = Math.round(width * 0.16);
      const rightGoalX = Math.round(width * 0.84);
      const rinkCenterY = height * 0.54;

      const arenaLeft = Math.max(24, width * 0.06);
      const arenaRight = Math.max(arenaLeft + 60, width * 0.94);
      const arenaCenter = (arenaLeft + arenaRight) * 0.5;
      const arenaHalfW = (arenaRight - arenaLeft) * 0.48;

      if (animate) {
        if (stopped) {
          propAlpha = Math.min(1, propAlpha + dt * 1.3);
          [leftGoalieX] = moveTowardAtConstantSpeed(leftGoalieX, 0, leftGoalX + 10, 0, stepPx);
          [rightGoalieX] = moveTowardAtConstantSpeed(rightGoalieX, 0, rightGoalX - 10, 0, stepPx);
        } else {
          propAlpha = Math.max(0, propAlpha - dt * 1.1);
          [leftGoalieX] = moveTowardAtConstantSpeed(leftGoalieX, 0, -12, 0, stepPx);
          [rightGoalieX] = moveTowardAtConstantSpeed(rightGoalieX, 0, width + 12, 0, stepPx);
        }

        for (let i = trails.length - 1; i >= 0; i--) {
          trails[i].alpha -= dt * (stopped ? 0.36 : 0.7);
          if (trails[i].alpha <= 0.015) {
            trails.splice(i, 1);
          }
        }
      } else {
        propAlpha = stopped ? 1 : 0;
        leftGoalieX = leftGoalX + 10;
        rightGoalieX = rightGoalX - 10;
      }

      for (const tr of trails) {
        ctx.fillStyle = `rgba(255, 255, 255, ${tr.alpha.toFixed(3)})`;
        ctx.fillRect(Math.round(tr.x), Math.round(tr.y), Math.round(tr.len), 1);
      }

      if (propAlpha > 0.01) {
        const leftGoalieY = rinkCenterY + Math.sin(timeSec * 0.9) * 3;
        drawGoalNet(ctx, leftGoalX, rinkCenterY, 'right', propAlpha);
        drawPixelPlayer(ctx, leftGoalieX, leftGoalieY + 2, 'red', 1, true, 0, propAlpha);
      }

      trailTimer += dt;
      const shouldSpawnTrail = animate && trailTimer >= 0.075;
      if (shouldSpawnTrail) trailTimer = 0;

      const renderList: Array<{ y: number; draw: () => void }> = [];
      let puckAnchorX = arenaCenter;
      let puckAnchorY = rinkCenterY + 5;
      let anyVisible = propAlpha > 0.01 || trails.length > 0;

      for (let i = 0; i < skaters.length; i++) {
        const s = skaters[i];
        const prevX = s.x;

        if (!animate && stopped) {
          s.x = arenaCenter + Math.sin(1.4 * s.speedX + s.phaseX) * arenaHalfW * 0.85;
          s.y = rinkCenterY + s.baseOffset * height;
          s.alpha = 1;
        } else if (stopped) {
          if (s.alpha <= 0.01) {
            const [cx, cy] = getCornerCoords(s.entrySide, s.entryCornerBottom);
            s.x = cx;
            s.y = cy;
          }
          const targetX =
            arenaCenter +
            Math.sin(timeSec * s.speedX + s.phaseX) * arenaHalfW * (0.78 + (i % 2) * 0.2);
          const targetY = Math.max(
            18,
            Math.min(
              height - 14,
              rinkCenterY +
                s.baseOffset * height +
                Math.sin(timeSec * s.speedY + s.phaseY) * (height * 0.22)
            )
          );
          [s.x, s.y] = moveTowardAtConstantSpeed(s.x, s.y, targetX, targetY, stepPx);
          s.alpha = Math.min(1, s.alpha + dt * 1.4);

          if (Math.abs(s.x - prevX) > 0.05) {
            s.dir = s.x >= prevX ? 1 : -1;
          }
        } else if (s.alpha > 0.01) {
          const [exitX, exitY] = getCornerCoords(s.exitSide, s.exitCornerBottom);
          [s.x, s.y] = moveTowardAtConstantSpeed(s.x, s.y, exitX, exitY, stepPx);
          s.dir = s.exitSide === 'left' ? -1 : 1;

          const edgeDist = s.exitSide === 'left' ? Math.max(0, s.x) : Math.max(0, width - s.x);
          const edgeFactor = Math.min(1, edgeDist / Math.max(54, width * 0.14));
          s.alpha = Math.max(0, Math.min(s.alpha - dt * 0.72, edgeFactor));
        } else {
          s.alpha = 0;
        }

        if (i === 1) {
          puckAnchorX = s.x + s.dir * 6;
          puckAnchorY = s.y + 5;
        }

        if (s.alpha > 0.01) {
          anyVisible = true;
          if (shouldSpawnTrail && trails.length < 44 && s.alpha > 0.2) {
            trails.push({
              x: s.x - s.dir * 5,
              y: s.y + 5,
              len: 8 + (i % 3) * 5,
              alpha: 0.22 * s.alpha,
            });
          }

          const dirSnap = s.dir;
          const xSnap = s.x;
          const ySnap = s.y;
          const alphaSnap = s.alpha;
          const teamSnap = s.team;
          const strideSnap = timeSec * 8.5 + i;
          renderList.push({
            y: ySnap,
            draw: () =>
              drawPixelPlayer(ctx, xSnap, ySnap, teamSnap, dirSnap, false, strideSnap, alphaSnap),
          });
        }
      }

      if (propAlpha > 0.05) {
        ctx.save();
        ctx.globalAlpha = propAlpha;
        ctx.fillStyle = '#e4e4e7';
        ctx.fillRect(Math.round(puckAnchorX), Math.round(puckAnchorY), 3, 2);
        ctx.restore();
      }

      renderList.sort((a, b) => a.y - b.y);
      for (const item of renderList) {
        item.draw();
      }

      if (propAlpha > 0.01) {
        const rightGoalieY = rinkCenterY + Math.cos(timeSec * 0.85) * 3;
        drawGoalNet(ctx, rightGoalX, rinkCenterY, 'left', propAlpha);
        drawPixelPlayer(ctx, rightGoalieX, rightGoalieY + 2, 'teal', -1, true, 0, propAlpha);
      }

      if (!stopped && !anyVisible) {
        stopLoop();
      }
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const tick = (now: number) => {
      if (document.hidden) {
        rafId = null;
        return;
      }

      const dt = lastTime > 0 ? Math.min(0.05, (now - lastTime) / 1000) : 0.016;
      lastTime = now;

      if (motionQuery?.matches) {
        drawFrame(1.4, 0, false);
        rafId = null;
        return;
      }

      drawFrame(now / 1000, dt, true);
      if (rafId !== null) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const startLoop = () => {
      if (document.hidden) {
        stopLoop();
        return;
      }
      if (motionQuery?.matches) {
        stopLoop();
        drawFrame(1.4, 0, false);
        return;
      }
      if (rafId === null) {
        lastTime = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    ctrlRef.current = {
      onStateChange: (stoppedNow: boolean) => {
        if (stoppedNow) {
          for (let i = 0; i < skaters.length; i++) {
            const s = skaters[i];
            if (s.alpha <= 0.01) {
              const [cx, cy] = getCornerCoords(s.entrySide, s.entryCornerBottom);
              s.x = cx;
              s.y = cy;
            }
          }
        } else {
          for (const s of skaters) {
            s.exitSide = s.x < width * 0.5 ? 'left' : 'right';
            s.exitCornerBottom = s.y >= height * 0.5;
          }
        }
        startLoop();
      },
    };

    syncSize();
    if (isStoppedRef.current) {
      startLoop();
    } else {
      drawFrame(1.4, 0, false);
    }

    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            syncSize();
            if (motionQuery?.matches || (!isStoppedRef.current && rafId === null)) {
              drawFrame(1.4, 0, false);
            }
          })
        : null;
    observer?.observe(host);

    const onVisibility = () => {
      if (document.hidden) stopLoop();
      else if (isStoppedRef.current || skaters.some((s) => s.alpha > 0.01)) startLoop();
    };
    const onMotion = () => startLoop();

    document.addEventListener('visibilitychange', onVisibility);
    motionQuery?.addEventListener('change', onMotion);

    return () => {
      stopLoop();
      ctrlRef.current = null;
      observer?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      motionQuery?.removeEventListener('change', onMotion);
    };
  }, []);

  useEffect(() => {
    ctrlRef.current?.onStateChange(isStopped);
  }, [isStopped]);

  return (
    <div
      ref={hostRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 rounded-xl overflow-hidden z-20"
    >
      <canvas ref={canvasRef} className="absolute inset-0 w-full h-full block pointer-events-none" />
    </div>
  );
}
