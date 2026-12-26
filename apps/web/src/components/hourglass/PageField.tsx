/**
 * PageField - 工作面的 2D 粒子云层（此刻 / 成长 之外）。
 *
 * 只画背景，不承载任何交互：canvas 绝对定位铺满舞台、pointer-events:none，
 * 因此不会改动任何页面的排版或点击区域（上一轮正是把版式改坏了）。
 */
import { useEffect, useRef } from 'react';
import { createPageField, type PageFieldForm, type PageFieldHandle } from './page-field';

export default function PageField({
  form,
  dark = false,
  reduced = false,
  paused = false,
}: {
  form: PageFieldForm;
  dark?: boolean;
  reduced?: boolean;
  paused?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const handleRef = useRef<PageFieldHandle | null>(null);
  const formRef = useRef(form);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const handle = createPageField(el, { form: formRef.current, dark, reduced });
    handleRef.current = handle;
    return () => {
      handle.destroy();
      handleRef.current = null;
    };
    // 建一次即可；form / dark / reduced 走下面的 setter，避免重建粒群
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    formRef.current = form;
    handleRef.current?.setForm(form);
  }, [form]);

  useEffect(() => {
    handleRef.current?.setDark(dark);
  }, [dark]);

  useEffect(() => {
    handleRef.current?.setReduced(reduced);
  }, [reduced]);

  useEffect(() => {
    handleRef.current?.setPaused(paused);
  }, [paused]);

  return (
    <canvas
      ref={canvasRef}
      className="gp-page-field"
      data-page-field={form}
      aria-hidden="true"
    />
  );
}