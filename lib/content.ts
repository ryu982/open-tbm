/**
 * 현장용 콘텐츠 카드.
 *
 * 카드 본문은 짧은 실행 요약으로 유지하고, 원문·법령은 공식 출처 링크로
 * 확인하도록 합니다. 기록에 적용할 때는 이 메타데이터를 함께 snapshot하여
 * 나중에 콘텐츠가 바뀌어도 당시 사용한 자료를 추적할 수 있게 합니다.
 */
export type ContentItem = {
  id: string;
  category: '루틴점검' | 'TBM 주제' | '교육' | '근골격계 예방체조' | '비상대응';
  title: string;
  summary: string;
  reviewDate: string;
  version: string;
  sourceOrg: string;
  sourceTitle: string;
  sourceUrl: string;
  disclaimer: string;
};

const KOSHA = '한국산업안전보건공단';
const REVIEWED = '2026.08';
const DISCLAIMER = '현장 여건과 최신 법령을 확인한 뒤 적용하세요.';

export const CONTENT: ContentItem[] = [
  {
    id: 'r1',
    category: '루틴점검',
    title: '작업 전 5분 안전점검',
    summary: '보호구 착용, 장비 상태, 작업구역 정리, 통로 확보, 비상연락망을 순서대로 확인합니다.',
    reviewDate: REVIEWED,
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '작업 전 안전점검회의(TBM) 활용 서식(예시)',
    sourceUrl: 'https://edu.kosha.or.kr/headquater/support/pds/filedownload/20240618161529_4648504880514822912_pdf',
    disclaimer: DISCLAIMER,
  },
  {
    id: 't1',
    category: 'TBM 주제',
    title: '중량물 취급과 협착 예방',
    summary: '유도자 배치와 신호를 통일하고, 손 끼임 위험구역에 접근하지 않으며, 작업 전 하중·지반 상태를 확인합니다.',
    reviewDate: REVIEWED,
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '위험성평가 절차 및 TBM 공유 안내',
    sourceUrl: 'https://www.kosha.or.kr/ebook/fcatalog/access/ecatalogt.jsp?Dir=545&callmode=normal&catimage=&eclang=ko&start=22&um=s',
    disclaimer: DISCLAIMER,
  },
  {
    id: 'e1',
    category: '교육',
    title: '개인보호구 올바른 착용',
    summary: '작업에 맞는 보호구를 선택하고 손상·유효기간을 확인한 뒤 올바르게 착용합니다.',
    reviewDate: REVIEWED,
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '안전한 보호구 착용 길잡이',
    sourceUrl: 'https://miis.kosha.or.kr/oshci/info/viewDataInfo.do?bbsNo=2608&bbsType=B32',
    disclaimer: DISCLAIMER,
  },
  {
    id: 'm1',
    category: '근골격계 예방체조',
    title: '작업 전 스트레칭 3분',
    summary: '목·어깨·허리·무릎을 무리 없이 움직이고 통증이 있으면 중지합니다. 의료적 처치를 대신하지 않습니다.',
    reviewDate: REVIEWED,
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '직업건강 가이드라인 — 근골격계질환 예방',
    sourceUrl: 'https://kosha.or.kr/kosha/data/musculoskeletalPreventionData_A.do?articleNo=423772&attachNo=239316&mode=download',
    disclaimer: '통증·질환이 있으면 무리하지 말고 의료진의 안내를 우선하세요.',
  },
  {
    id: 'e2',
    category: '비상대응',
    title: '화재·부상 발생 시 초기 대응',
    summary: '작업을 중지하고 주변에 알린 뒤 119 신고, 대피, 응급조치 순으로 대응하며 현장 지휘에 따릅니다.',
    reviewDate: REVIEWED,
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '사업장 비상상황 대비·응급조치 안내',
    sourceUrl: 'https://www.kosha.or.kr/ebook/fcatalog/access/ecatalogt.jsp?Dir=560&callmode=normal&catimage=&eclang=ko&start=22&um=s',
    disclaimer: '응급상황에서는 119와 사업장 비상대응 절차를 우선 따르세요.',
  },
];
