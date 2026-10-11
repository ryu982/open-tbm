import nodemailer, { type Transporter } from "nodemailer";

export interface RegistrationNotification {
  email: string;
  applicantEmail: string;
  workplaceName: string;
  requestId: string;
  requestedAt: string;
  appOrigin?: string;
}

export interface Mailer {
  sendOtp(input: { email: string; code: string; purpose: string }): Promise<void>;
  sendRegistrationRequest(input: RegistrationNotification): Promise<void>;
}

export interface SignatureMail {
  email: string; name: string; workplaceName: string; date: string; url: string;
}
export interface SignatureMailer {
  sendSignature(input: SignatureMail): Promise<{messageId:string}>;
}

export class SmtpMailer implements Mailer {
  private readonly transporter: Transporter;

  constructor(
    smtpUrl: string,
    private readonly from: string
  ) {
    const options = new URL(smtpUrl);
    options.searchParams.set('connectionTimeout', '15000');
    options.searchParams.set('greetingTimeout', '15000');
    options.searchParams.set('socketTimeout', '45000');
    this.transporter = nodemailer.createTransport(options.toString());
  }

  async sendSignature(input:SignatureMail):Promise<{messageId:string}> {
    const info=await this.transporter.sendMail({from:this.from,to:input.email,
      subject:`[TBM] ${input.date} 참여 확인 및 서명 요청`,
      text:[`${input.name}님, ${input.workplaceName}의 TBM 참여 확인 요청입니다.`,
        `실시일: ${input.date}`,'아래 본인 전용 링크에서 내용을 확인하고 참여 확인과 직접 서명을 제출해 주세요.',
        input.url,'링크는 요청 생성 후 7일간 유효합니다. 다른 사람에게 전달하지 마세요.',
        '본인의 참여 내용이 아니거나 확인할 수 없다면 사업장 담당자에게 문의해 주세요.'].join('\n'),
      disableFileAccess:true,disableUrlAccess:true});
    if(!info.accepted?.some(address=>String(address).toLowerCase()===input.email.toLowerCase())) {
      const error=new Error('Recipient rejected');Object.assign(error,{code:'EENVELOPE',responseCode:550});throw error;
    }
    return {messageId:info.messageId};
  }

  async sendOtp({ email, code, purpose }: { email: string; code: string; purpose: string }): Promise<void> {
    const subject = purpose === "login" ? "Your TBM sign-in code" : "Your TBM verification code";
    await this.transporter.sendMail({
      from: this.from,
      to: email,
      subject,
      text: `Your TBM verification code is ${code}. It expires in 5 minutes. If you did not request it, you can ignore this email.`
    });
  }

  async sendRegistrationRequest(input: RegistrationNotification): Promise<void> {
    const requestedAt = new Intl.DateTimeFormat("ko-KR", {
      timeZone: "Asia/Seoul", dateStyle: "medium", timeStyle: "medium"
    }).format(new Date(input.requestedAt));
    await this.transporter.sendMail({
      from: this.from,
      to: input.email,
      subject: "[TBM] 사업장 등록 승인 요청",
      text: [
        "새로운 사업장 등록 요청이 접수되었습니다.",
        "신청자의 이메일 인증이 완료되어 운영관리자 승인을 기다리고 있습니다.",
        "",
        `사업장명: ${input.workplaceName}`,
        `신청 이메일: ${input.applicantEmail}`,
        `접수 시각: ${requestedAt} (한국 시간)`,
        `요청 번호: ${input.requestId}`,
        "",
        "운영관리자 계정으로 로그인한 뒤 ‘사업장 계정 관리’의 ‘등록 요청’에서 승인 또는 거절해 주세요.",
        ...(input.appOrigin ? [`서비스 접속: ${input.appOrigin}`] : [])
      ].join("\n")
    });
  }
}
