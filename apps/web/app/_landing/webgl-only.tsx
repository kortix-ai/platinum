'use client';

// WebGL is decoration on the landing, never a requirement. A browser that cannot create a WebGL context
// (hardware acceleration off, a blocklisted GPU, a VM or remote desktop without one, a hardened browser)
// made Paper Shaders ("WebGL is not supported in this browser") and three.js ("Error creating WebGL
// context") throw from their effects, and the throw took the whole home page down to app/error: "This page
// couldn't load". WebGLOnly mounts its children only where a context can be created, so those browsers do
// not even download three.js, and it catches whatever the children still throw (a lost context, a context
// limit), showing `fallback` in both cases.

import { Component, useEffect, useState, type ReactNode } from 'react';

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

let probed: boolean | undefined;

/** probeWebGL(document), once per page. */
export function canUseWebGL(): boolean {
  return (probed ??= probeWebGL(document));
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

export default function WebGLOnly({ children, fallback = null }: { children: ReactNode; fallback?: ReactNode }) {
  // null until the first effect: the children are client-only (dynamic, ssr: false) and rendered nothing
  // on the server and on the first client paint before this existed, so waiting one effect changes nothing.
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => setOk(canUseWebGL()), []);
  if (ok === null) return null;
  return ok ? <CatchScene fallback={fallback}>{children}</CatchScene> : <>{fallback}</>;
}
