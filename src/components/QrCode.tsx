// 2026-12-13：用 qrcode 在本地把配对串画进 canvas，不依赖网络图片。
import { useEffect, useRef, useState } from 'react';
import * as QRCode from 'qrcode';

type QrCodeProps = {
  text: string;
  size?: number;
};

export function QrCode({ text, size = 220 }: QrCodeProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<'loading' | 'done' | 'error'>('loading');
  const [error, setError] = useState('');

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let active = true;
    setState('loading');
    setError('');
    QRCode.toCanvas(canvas, text, { errorCorrectionLevel: 'M', margin: 2, width: size })
      .then(() => {
        if (active) setState('done');
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : '二维码生成失败');
        setState('error');
      });
    return () => {
      active = false;
    };
  }, [text, size]);

  return (
    <div className="flex flex-col items-center gap-2">
      <canvas ref={canvasRef} className={state === 'done' ? 'max-w-full' : 'hidden'} aria-label="配对二维码" />
      {state === 'loading' ? <p className="text-sm text-muted-foreground">二维码生成中…</p> : null}
      {state === 'error' ? <p className="text-sm text-error-emphasis">二维码生成失败：{error}</p> : null}
    </div>
  );
}
