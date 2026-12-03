import { useLayoutEffect, useRef } from 'react';
import { prefersReducedMotion } from '../services/preferenceStore.ts';

export function playChatEntrance(element: HTMLElement, x: number, y = 0) {
  if (prefersReducedMotion() || !element.animate) return;
  const animation = element.animate([
    { opacity: 0, translate: `${x}px ${y}px` },
    { opacity: 1, translate: '0px 0px' },
  ], { duration: 180, easing: 'ease-out' });
  const stop = () => { if (prefersReducedMotion()) animation.cancel(); };
  const cleanup = () => window.removeEventListener('hlchat:motion-change', stop);
  window.addEventListener('hlchat:motion-change', stop);
  void animation.finished.then(cleanup, cleanup);
  return animation;
}

export function useTransitionDirection<T extends HTMLElement = HTMLDivElement>(index: number, distance: number, media?: string) {
  const element = useRef<T>(null);
  const previous = useRef(index);
  useLayoutEffect(() => {
    const direction = Math.sign(index - previous.current);
    previous.current = index;
    if (!direction || !element.current || (media && !matchMedia(media).matches)) return;
    const animation = playChatEntrance(element.current, direction * distance);
    return () => animation?.cancel();
  }, [index, distance, media]);
  return element;
}
