'use client';

// WebGL is decoration on the landing, never a requirement. A browser that cannot create a WebGL context
// (hardware acceleration off, a blocklisted GPU, a VM or remote desktop without one, a hardened browser)
// made Paper Shaders ("WebGL is not supported in this browser") and three.js ("Error creating WebGL
// context") throw from their effects, and the throw took the whole home page down to app/error: "This page
// couldn't load". WebGLOnly mounts its children only where a context can be created, so those browsers do
// not even download three.js, and it catches whatever the children still throw (a lost context, a context
// limit), showing `fallback` in both cases.

import { Component, useEffect, useRef, useState, type ReactNode } from 'react';

/** Whether `doc` hands out a WebGL context; the probe context is released at once. */
export function probeWebGL(doc: Pick<Document, 'createElement'>): boolean {
  try {
    const canvas = doc.createElement('canvas');
    const gl = (canvas.getContext('webgl2') ?? canvas.getContext('webgl')) as WebGLRenderingContext | null;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return !!gl;
  } catch {
    return false;
  }
}

// Keyed by the document, which is one per page: a module-level flag outlives the document it probed wherever
// one module instance serves several documents, as in a test process that mounts each case in a fresh window.
const probed = new WeakMap<Document, boolean>();

/** probeWebGL(document), once per page. */
export function canUseWebGL(): boolean {
  let ok = probed.get(document);
  if (ok === undefined) probed.set(document, (ok = probeWebGL(document)));
  return ok;
}

class CatchScene extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.warn('[landing] a WebGL scene failed; showing its still instead.', error);
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * How close the box must come before the scene mounts: one and a half viewports. On a phone the journey pane is
 * the last thing on the page (6,646 px down at 390x844), and before this the 146 KB three.js chunk, the largest
 * script on the page, downloaded and built its first scene on load for a reader who might never get there.
 * On a desktop the pane is on screen from the start, so it mounts on the first observer callback as before.
 */
export const NEAR_MARGIN = '150% 0px';

export default function WebGLOnly({ children, fallback = null, near = NEAR_MARGIN }: { children: ReactNode; fallback?: ReactNode; near?: string }) {
  // null until the box is near the viewport: the children are client-only (dynamic, ssr: false) and render
  // nothing on the server either, and a dynamic import only fetches its chunk once it renders. The wrapper is an
  // absolute inset-0 box like both scenes it holds, so it only gives the observer something to watch.
  const box = useRef<HTMLDivElement | null>(null);
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof IntersectionObserver === 'undefined') return setOk(canUseWebGL());
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      setOk(canUseWebGL());
    }, { rootMargin: near });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  return (
    <div ref={box} style={{ position: 'absolute', inset: 0 }}>
      {ok === null ? null : ok ? <CatchScene fallback={fallback}>{children}</CatchScene> : fallback}
    </div>
  );
}
