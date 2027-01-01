import logos from '@iconify-json/logos/icons.json';
import lucide from '@iconify-json/lucide/icons.json';
import ph from '@iconify-json/ph/icons.json';
import simpleIcons from '@iconify-json/simple-icons/icons.json';
import solar from '@iconify-json/solar/icons.json';
import thesvgColor from '@iconify-json/thesvg-color/icons.json';
import { parse, SvgAst } from 'react-native-svg';

type IconData = {
  body: string;
  height?: number;
  width?: number;
};

type IconCollection = {
  height?: number;
  width?: number;
  icons: Record<string, IconData>;
  aliases?: Record<string, { parent: string }>;
};

const collections: Record<string, IconCollection> = {
  logos: logos as IconCollection,
  lucide: lucide as IconCollection,
  ph: ph as IconCollection,
  'simple-icons': simpleIcons as IconCollection,
  solar: solar as IconCollection,
  'thesvg-color': thesvgColor as IconCollection,
};

type IconifyIconProps = {
  color?: string;
  name: `${string}:${string}`;
  size?: number;
};

// Parsing SVG markup is expensive; `SvgXml` re-parses on every mount, which made
// screens with many icons slow to show even when their data was already cached.
// Parse each icon/color pair once and reuse the tree everywhere.
const astCache = new Map<string, ReturnType<typeof parse>>();

function iconAst(name: string, color: string) {
  const cacheKey = `${name}|${color}`;
  if (astCache.has(cacheKey)) return astCache.get(cacheKey)!;
  const [prefix, iconName] = name.split(':');
  const collection = collections[prefix];
  // Renamed icons live under `aliases`; follow them to the real icon.
  const icon = collection?.icons[iconName] ?? collection?.icons[collection.aliases?.[iconName]?.parent ?? ''];
  let ast: ReturnType<typeof parse> = null;
  if (icon) {
    const width = icon.width ?? collection.width ?? 24;
    const height = icon.height ?? collection.height ?? 24;
    const body = icon.body.replace(/currentColor/g, color);
    try { ast = parse(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">${body}</svg>`); } catch { ast = null; }
  }
  astCache.set(cacheKey, ast);
  return ast;
}

export function IconifyIcon({ color = '#111111', name, size = 20 }: IconifyIconProps) {
  const ast = iconAst(name, color);
  if (!ast) return null;
  return <SvgAst ast={ast} override={{ height: size, width: size }} />;
}
