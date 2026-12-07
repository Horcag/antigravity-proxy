import { Fragment, useEffect, useRef, useState } from 'react';

const INLINE_URL_RE = /https?:\/\/[^\s"'<>\\]+/g;
const TRAILING_PUNCTUATION_RE = /[.,);\]}]+$/;

function toSafeHttpUrl(candidate: string): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback to textarea selection below.
  }
  if (typeof document === 'undefined') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(area);
  }
}

export function CopyUrlButton({
  url,
  label = 'Копировать',
  copiedLabel = 'Скопировано',
}: {
  url: string;
  label?: string;
  copiedLabel?: string;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
  }, []);

  async function onCopy() {
    const ok = await copyTextToClipboard(url);
    setState(ok ? 'copied' : 'failed');
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setState('idle'), 2000);
  }

  return (
    <button
      type="button"
      className="agp-copy-link-btn"
      onClick={() => void onCopy()}
      aria-label={`${label}: ${url}`}
      title={url}
    >
      {state === 'copied' ? copiedLabel : state === 'failed' ? 'Ошибка' : label}
    </button>
  );
}

export function ExternalLinkWithCopy({
  href,
  label,
  className,
}: {
  href: string;
  label?: string;
  className?: string;
}) {
  const safeHref = toSafeHttpUrl(href);
  if (!safeHref) return <>{label ?? href}</>;
  return (
    <span className={`agp-link-group${className ? ` ${className}` : ''}`}>
      <a
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        className="agp-external-link"
        title={safeHref}
      >
        {label ?? safeHref}
      </a>
      <CopyUrlButton url={safeHref} />
    </span>
  );
}

export function LinkedText({ text }: { text: string }) {
  if (!text || (!text.includes('http://') && !text.includes('https://'))) {
    return <>{text}</>;
  }
  const nodes: Array<string | { url: string; trailing: string }> = [];
  let lastIndex = 0;
  const re = new RegExp(INLINE_URL_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    const cleaned = raw.replace(TRAILING_PUNCTUATION_RE, '');
    const trailing = raw.slice(cleaned.length);
    const safe = toSafeHttpUrl(cleaned);
    if (!safe) continue;
    if (start > lastIndex) nodes.push(text.slice(lastIndex, start));
    nodes.push({ url: safe, trailing });
    lastIndex = start + raw.length;
  }
  if (nodes.length === 0) return <>{text}</>;
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));

  return (
    <>
      {nodes.map((node, index) => (
        typeof node === 'string' ? (
          <Fragment key={index}>{node}</Fragment>
        ) : (
          <Fragment key={index}>
            <ExternalLinkWithCopy href={node.url} />
            {node.trailing}
          </Fragment>
        )
      ))}
    </>
  );
}
