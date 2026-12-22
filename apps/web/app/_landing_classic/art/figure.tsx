'use client';

// One voxel piece on its own, for a row or a card: drawn once, then left alone (hover only lifts it, in CSS).

import dynamic from 'next/dynamic';
import WebGLOnly from '../webgl-only';
import type { FigureId } from './figure-canvas';
import './art.css';

const FigureCanvas = dynamic(() => import('./figure-canvas'), { ssr: false });

export default function Figure({ id }: { id: FigureId }) {
  return <span className="art-figure" aria-hidden><WebGLOnly><FigureCanvas id={id} /></WebGLOnly></span>;
}
