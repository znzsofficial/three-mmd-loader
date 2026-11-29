

export interface TextureResolver {
  resolve(path: string, modelUrl?: string): Promise<string | URL | Blob | undefined>;
}

export type TextureMap = Record<string, string | URL | Blob>;

export function isMmdBmpLikeTexturePath(texturePath: string): boolean {
  return /\.(?:bmp|spa|sph)$/i.test(texturePath.trimEnd());
}

export function isMmdTgaLikeTexturePath(texturePath: string): boolean {
  return /\.tga$/i.test(texturePath.trimEnd());
}

export function isMmdDdsTexturePath(texturePath: string): boolean {
  return /\.dds(?:[?#].*)?$/i.test(texturePath.trimEnd());
}

export function createTextureResolver(
  textureResolver?: TextureResolver,
  textureMap?: TextureMap
): TextureResolver | undefined {
  if (!textureResolver && !textureMap) {
    return undefined;
  }

  return {
    async resolve(path, modelUrl) {
      const mapped = resolveMappedTexture(path, textureMap);
      if (mapped) {
        return mapped;
      }

      return (
        (await textureResolver?.resolve(path, modelUrl)) ?? resolveAdjacentTexture(path, modelUrl)
      );
    }
  };
}

export function resolveMappedTexture(
  texturePath: string,
  textureMap?: TextureMap
): string | URL | Blob | undefined {
  if (!textureMap) {
    return undefined;
  }

  const normalized = normalizeMmdTexturePath(texturePath);
  const mapped = textureMap[texturePath] ?? textureMap[normalized] ?? textureMap[`./${normalized}`];
  if (mapped) {
    return mapped;
  }

  const normalizedLower = normalized.toLowerCase();
  for (const [key, value] of Object.entries(textureMap)) {
    if (normalizeMmdTexturePath(key).toLowerCase() === normalizedLower) {
      return value;
    }
  }

  return undefined;
}

export function normalizeMmdTexturePath(texturePath: string): string {
  // PMX authored on Windows can retain trailing spaces absent from the actual file name.
  return texturePath.trimEnd().replaceAll("\\", "/").replace(/^\.\/+/, "");
}

export function resolveAdjacentTexture(
  texturePath: string,
  modelUrl: string | undefined
): string | undefined {
  if (!modelUrl) {
    return undefined;
  }

  const reference = texturePath.trimEnd();
  if (/^[a-z]:/i.test(reference) || reference.startsWith("\\")) {
    return undefined;
  }
  const absolute = isAbsoluteUrl(reference);
  const path = absolute || reference.startsWith("//")
    ? reference
    : encodeAdjacentTexturePath(normalizeMmdTexturePath(reference));
  if (!path) {
    return undefined;
  }

  if (typeof location === "undefined" && !isAbsoluteUrl(modelUrl)) {
    if (absolute || path.startsWith("/")) {
      return path;
    }
    const normalizedModelUrl = normalizeMmdTexturePath(modelUrl);
    const basePath = normalizedModelUrl.includes("/")
      ? normalizedModelUrl.slice(0, normalizedModelUrl.lastIndexOf("/") + 1)
      : "";
    return `${basePath}${path}`;
  }

  try {
    return new URL(path, new URL(".", new URL(modelUrl, browserBaseHref()))).toString();
  } catch {
    return undefined;
  }
}

function encodeAdjacentTexturePath(path: string): string | undefined {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment) continue;
    if (segment === "." || segment === "..") {
      segments.push(segment);
      continue;
    }

    // Validate nested escapes before passing the URL to a server. Only the first
    // UTF-8 decoding affects the requested filename.
    let checked = segment;
    while (/%[\da-f]{2}/i.test(checked)) {
      checked = checked.replace(/%([\da-f]{2})/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16))
      );
    }
    // eslint-disable-next-line no-control-regex -- C0 controls and DEL are invalid path characters.
    if (checked === "." || checked === ".." || /[/\\\x00-\x1f\x7f]/.test(checked)) {
      return undefined;
    }

    let filename = segment;
    try { filename = decodeURIComponent(segment); } catch { /* Preserve literal percent signs. */ }
    try { segments.push(encodeURIComponent(filename)); } catch { return undefined; }
  }
  if (!segments.length) return undefined;
  return (path.startsWith("/") ? "/" : "") + segments.join("/");
}

export function isAbsoluteUrl(url: string): boolean {
  return /^[a-z][a-z\d+.-]*:/i.test(url);
}

function browserBaseHref(): string {
  return typeof location === "undefined" ? "http://localhost/" : location.href;
}
