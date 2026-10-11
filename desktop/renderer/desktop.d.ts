export {};

declare global {
  interface TBMDesktopRequest {
    path: string;
    method: string;
    bodyBase64?: string;
    headers?: Record<string, string>;
  }

  interface TBMDesktopResponse {
    status: number;
    headers: Record<string, string>;
    bodyBase64: string;
  }

  interface Window {
    tbmDesktop?: {
      request(input: TBMDesktopRequest): Promise<TBMDesktopResponse>;
    };
  }
}
