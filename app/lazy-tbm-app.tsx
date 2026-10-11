import {
  memo,
  useEffect,
  useState,
  type ComponentProps,
  type ComponentType,
} from 'react';

type EditorProps = ComponentProps<typeof import('./tbm-app').default>;

// Memoized: the parent re-renders on every vault status change, while the
// editor's props stay referentially stable between those updates.
export default memo(function LazyTBMApp(props: EditorProps) {
  const [Editor, setEditor] = useState<ComponentType<EditorProps> | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void import('./tbm-app').then(
      (module) => {
        if (!cancelled) setEditor(() => module.default);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);
  if (Editor) return <Editor {...props} />;
  return (
    <div className="p-6 text-center">
      <output>
        {failed
          ? '기록 화면을 불러오지 못했습니다. 연결 상태를 확인해 주세요.'
          : '기록 화면을 불러오는 중입니다.'}
      </output>
      {failed && (
        <button
          className="action-primary mt-4"
          onClick={() => window.location.reload()}
        >
          새로고침하여 화면 재시도
        </button>
      )}
    </div>
  );
});
