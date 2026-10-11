import type { ReactNode } from 'react';
import { LoaderCircle, LockKeyhole, ShieldCheck } from 'lucide-react';
import loginSafetyImage from './assets/tbm-login-safety.webp';

export function AuthShell({ children }: { children: ReactNode }) {
  return (
    <main className="auth-layout">
      <div className="auth-card">
        <aside className="auth-visual" aria-label="TBM 안전기록 소개">
          {/* This local decorative asset is shared by the web and desktop builds. */}
          {/* oxlint-disable-next-line no-img-element */}
          <img
            className="auth-visual-image"
            src={
              typeof loginSafetyImage === 'string'
                ? loginSafetyImage
                : loginSafetyImage.src
            }
            alt=""
            width={1254}
            height={1254}
            fetchPriority="high"
            decoding="async"
            draggable={false}
          />
          <div className="auth-visual-copy">
            <p className="auth-eyebrow">하루의 시작, TBM 안전기록</p>
            <h2>
              작업 전 안전점검,
              <br />
              기록으로 남기세요.
            </h2>
            <p className="auth-visual-description">
              현장에서 확인한 안전을
              <br />
              오늘의 기록으로 이어갑니다.
            </p>
          </div>
          <p className="auth-visual-footer">
            TBM일지 <span aria-hidden="true">·</span> 현장 사진{' '}
            <span aria-hidden="true">·</span> PDF 보관
          </p>
        </aside>
        <div className="auth-content">
          <p className="auth-overline">
            <LockKeyhole size={15} aria-hidden="true" />
            나의 안전기록 시작하기
          </p>
          {children}
          <p className="auth-security-note">
            <ShieldCheck size={17} aria-hidden="true" />
            기록과 사진은 암호화해 보관합니다.
          </p>
        </div>
      </div>
    </main>
  );
}

export function LoginStatus() {
  return (
    <div className="auth-status">
      <div className="auth-status-icon" aria-hidden="true">
        <LoaderCircle size={30} strokeWidth={1.8} />
      </div>
      <h1>
        로그인 상태를
        <br />
        확인하고 있어요
      </h1>
      <output className="auth-status-description" aria-live="polite">
        안전기록을 열기 위해 로그인 정보를 확인합니다.
      </output>
      <p className="auth-status-hint">잠시만 기다려 주세요.</p>
      <progress className="sr-only" aria-label="로그인 상태 확인 중" />
      <div className="auth-progress" aria-hidden="true">
        <span />
      </div>
    </div>
  );
}
