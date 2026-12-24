import * as THREE from 'three';
import { LANGUAGES, type LanguageEntry } from '../data/languages';

export interface PhraseAtlasEntry {
  index: number;
  language: LanguageEntry;
  /** Normalized UV bounds in the atlas: [u0, v0, u1, v1] (Three.js bottom-left V origin) */
  uvRect: [number, number, number, number];
  /** Physical width / height ratio of the phrase quad */
  aspect: number;
}

export interface TextAtlasResult {
  texture: THREE.CanvasTexture;
  entries: PhraseAtlasEntry[];
  dispose: () => void;
}

async function ensureFontsLoaded(languages: LanguageEntry[]): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document)) return;

  const loadPromises: Promise<unknown>[] = [];
  const seen = new Set<string>();

  for (const lang of languages) {
    const primary = lang.fontFamily.split(',')[0].trim();
    const key = `${primary}|${lang.phrase.slice(0, 4)}`;
    if (!seen.has(key)) {
      seen.add(key);
      loadPromises.push(
        document.fonts.load(`500 52px ${primary}`, lang.phrase).catch(() => undefined)
      );
    }
  }

  // Also load UI fonts
  loadPromises.push(
    document.fonts.load('italic 400 32px "Cormorant Garamond"', 'Love has no language').catch(() => undefined),
    document.fonts.load('400 16px "JetBrains Mono"', '0123456789 bud stem bloom quote').catch(() => undefined)
  );

  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 4500));
  await Promise.race([
    Promise.allSettled(loadPromises).then(() => document.fonts.ready),
    timeout,
  ]);
}

export async function createLanguageTextAtlas(
  renderer: THREE.WebGLRenderer
): Promise<TextAtlasResult> {
  await ensureFontsLoaded(LANGUAGES);

  const maxTex = renderer.capabilities.maxTextureSize || 4096;
  const atlasSize = Math.min(4096, maxTex);
  const scale = atlasSize / 4096;

  const canvas = document.createElement('canvas');
  canvas.width = atlasSize;
  canvas.height = atlasSize;

  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) {
    throw new Error('Could not initialize 2D context for language atlas');
  }

  ctx.clearRect(0, 0, atlasSize, atlasSize);

  const fontSize = Math.round(52 * scale);
  const padX = Math.round(22 * scale);
  const padY = Math.round(26 * scale);
  const cellGap = Math.round(16 * scale);
  const minCellHeight = Math.round(142 * scale);
  const maxLineWidth = Math.round(600 * scale);
  const lineHeight = Math.round(fontSize * 1.16);

  // First pass: measure all phrases cleanly with generous ascender/descender padding
  interface MeasuredItem {
    index: number;
    lang: LanguageEntry;
    lines: string[];
    cellWidth: number;
    cellHeight: number;
  }

  const measured: MeasuredItem[] = [];
  function wrapPhrase(text: string, maxWidth: number): string[] {
    const words = text.trim().split(/\s+/u);
    const lines: string[] = [];
    let line = '';

    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(candidate).width > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }

    if (line) lines.push(line);
    return lines;
  }

  for (let i = 0; i < LANGUAGES.length; i++) {
    const lang = LANGUAGES[i];
    ctx.font = `500 ${fontSize}px ${lang.fontFamily}`;
    ctx.direction = lang.rtl ? 'rtl' : 'ltr';
    const lines = wrapPhrase(lang.phrase, maxLineWidth);
    const textWidth = Math.max(...lines.map((line) => ctx.measureText(line).width));

    const cellWidth = Math.ceil(textWidth + padX * 2);
    const cellHeight = Math.ceil(Math.max(minCellHeight, lines.length * lineHeight + padY * 2));
    measured.push({
      index: i,
      lang,
      lines,
      cellWidth,
      cellHeight,
    });
  }

  // Shelf packing into atlasSize x atlasSize
  let cursorX = cellGap;
  let cursorY = cellGap;
  let shelfHeight = 0;
  const entries: PhraseAtlasEntry[] = [];

  for (const item of measured) {
    if (cursorX + item.cellWidth + cellGap > atlasSize) {
      cursorX = cellGap;
      cursorY += shelfHeight + cellGap;
      shelfHeight = 0;
    }

    if (cursorY + item.cellHeight + cellGap > atlasSize) {
      console.warn('Language atlas overflow at item', item.index);
      break;
    }

    const x0 = cursorX;
    const y0 = cursorY;
    const w = item.cellWidth;
    const h = item.cellHeight;

    ctx.save();
    ctx.font = `500 ${fontSize}px ${item.lang.fontFamily}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.direction = item.lang.rtl ? 'rtl' : 'ltr';

    // Subtle soft outer crisp halo inside alpha to enhance delicate legibility
    ctx.fillStyle = '#ffffff';
    const centerX = x0 + w * 0.5;
    const centerY = y0 + h * 0.52;
    const firstLineY = centerY - ((item.lines.length - 1) * lineHeight) / 2;
    item.lines.forEach((line, lineIndex) => {
      ctx.fillText(line, centerX, firstLineY + lineIndex * lineHeight);
    });
    ctx.restore();

    // UV conversion: canvas y=0 is top, Three.js CanvasTexture (flipY=true) has v=1 at top
    // Trim outer half of padding so quad tightly hugs the text while keeping anti-aliased edge
    const insetX = padX * 0.45;
    const insetY = padY * 0.35;
    const u0 = (x0 + insetX) / atlasSize;
    const u1 = (x0 + w - insetX) / atlasSize;
    const vTop = 1.0 - (y0 + insetY) / atlasSize;
    const vBottom = 1.0 - (y0 + h - insetY) / atlasSize;

    const effectiveW = w - insetX * 2;
    const effectiveH = h - insetY * 2;
    const aspect = Math.max(0.8, effectiveW / effectiveH);

    entries.push({
      index: item.index,
      language: item.lang,
      uvRect: [u0, vBottom, u1, vTop],
      aspect,
    });

    cursorX += w + cellGap;
    shelfHeight = Math.max(shelfHeight, h);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.flipY = true;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;

  return {
    texture,
    entries,
    dispose: () => {
      texture.dispose();
    },
  };
}
