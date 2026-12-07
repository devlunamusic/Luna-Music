import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

interface MarqueeTextProps {
  text: string;
  className?: string;
  children?: ReactNode;
}

export function MarqueeText({ text, className = '', children }: MarqueeTextProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [shiftPx, setShiftPx] = useState(0);

  useEffect(() => {
    const measure = () => {
      const container = containerRef.current;
      const span = textRef.current;
      if (!container || !span) return;
      const overflow = span.scrollWidth - container.clientWidth;
      setShiftPx(overflow > 2 ? Math.ceil(overflow + 4) : 0);
    };

    measure();
    const ro = new ResizeObserver(measure);
    if (containerRef.current) ro.observe(containerRef.current);
    if (textRef.current) ro.observe(textRef.current);
    return () => ro.disconnect();
  }, [text]);

  const durationSec = Math.max(6, shiftPx / 24 + 4.5);
  const style: CSSProperties = shiftPx > 0
    ? ({
        '--marquee-shift': `${shiftPx}px`,
        animation: `luna-marquee ${durationSec.toFixed(1)}s ease-in-out infinite`,
      } as CSSProperties)
    : {};

  return (
    <div ref={containerRef} className="w-full overflow-hidden whitespace-nowrap">
      <span
        ref={textRef}
        style={style}
        className={`inline-block whitespace-nowrap ${className}`}
      >
        {children ?? text}
      </span>
    </div>
  );
}
