import { useEffect, useState } from 'react';

export function useVisualHeight(enabled = true) {
  const [height, setHeight] = useState<number>();
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!enabled || !viewport) return;
    const resize = () => setHeight(viewport.scale === 1 ? viewport.height : undefined);
    resize();
    viewport.addEventListener('resize', resize);
    return () => viewport.removeEventListener('resize', resize);
  }, [enabled]);
  return height;
}
