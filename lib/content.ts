import { CONTENT_EXPANSION } from './content-expansion';

/**
 * 현장에서 재사용하는 TBM 콘텐츠의 타입과 기본 시드입니다.
 *
 * 기본 시드는 앱 업데이트로 바뀌지 않도록 런타임에서도 동결합니다. 기록에
 * 콘텐츠를 적용할 때는 `cloneContentItem`으로 복사해 사용하세요. 이렇게 하면
 * 사용자가 라이브러리 카드를 편집해도 이미 작성한 기록의 snapshot이 바뀌지
 * 않습니다.
 */

export type ContentCategory =
  | '루틴점검'
  | 'TBM 주제'
  | '교육'
  | '근골격계 예방체조'
  | '비상대응'
  | '기타';

export type ContentFieldType = 'text' | 'textarea' | 'boolean' | 'select';
export type ContentFieldValue = string | boolean | null;

export type ContentFieldDefinition = {
  id: string;
  label: string;
  type: ContentFieldType;
  required: boolean;
  placeholder?: string;
  options?: string[];
  order: number;
  /** Preserve field metadata introduced by a future library version. */
  [key: string]: unknown;
};

/**
 * A short, field-ready briefing block shown with a content card.  It is kept
 * separate from the record fields: workers can read the guidance immediately,
 * while the TBM log still records only the actual on-site confirmation.
 */
export type ContentGuideSection = {
  title: string;
  items: string[];
};

export type ContentItem = {
  id: string;
  category: ContentCategory;
  title: string;
  summary: string;
  reviewDate: string;
  version: string;
  sourceOrg: string;
  sourceTitle: string;
  sourceUrl: string;
  disclaimer: string;
  /** Concise operating guidance displayed in the library and selected TBM card. */
  guide?: ContentGuideSection[];
  /** Built-in metadata is optional so old/custom records remain readable. */
  builtinKey?: string;
  presetLabel?: string;
  fields?: ContentFieldDefinition[];
  origin?: 'builtin' | 'custom';
  createdAt?: number;
  updatedAt?: number;
  /** Preserve non-destructive extensions when a custom card is re-saved. */
  [key: string]: unknown;
};

const KOSHA = '한국산업안전보건공단';
const REVIEWED = '2026.09';
const DEFAULT_VERSION = '1.1';
const DISCLAIMER =
  '현장 여건·작업계획과 최신 법령을 확인한 뒤 적용하세요. 위험이 남아 있으면 작업을 멈추고 책임자에게 알리세요.';

const SOURCES = {
  tbm: {
    title: '작업 전 안전점검회의(TBM) 활용 서식(예시)',
    url: 'https://edu.kosha.or.kr/headquater/support/pds/filedownload/20240618161529_4648504880514822912_pdf',
  },
  riskAssessment: {
    title: '건설업 위험성평가 실시 규정',
    url: 'https://kosha.or.kr/kosha/data/constructionsafety.do?articleNo=440483&attachNo=250424&mode=download',
  },
  fall: {
    title: '건설업 안전보건 실무정보 — 추락 예방',
    url: 'https://www.kosha.or.kr/ebook/fcatalog/access/ecatalogt.jsp?Dir=436&callmode=normal&catimage=&eclang=ko&start=200&um=s',
  },
  hotWork: {
    title: '화재감시자 업무 매뉴얼',
    url: 'https://oshri.kosha.or.kr/kosha/data/screening_e.do?articleNo=410955&attachNo=232257&mode=download',
  },
  confinedSpace: {
    title: '현장 작업자를 위한 밀폐공간작업 안전',
    url: 'https://m.kosha.or.kr/images/20151121_0005.pdf',
  },
  electricity: {
    title: '안전보건 실무정보 — 배·분전반 안전관리',
    url: 'https://kosha.or.kr/ebook/fcatalog/access/ecatalogt.jsp?Dir=446&callmode=normal&eclang=ko&start=128&um=s',
  },
  excavation: {
    title: '굴착공사 안전보건 실무정보',
    url: 'https://www.kosha.or.kr/ebook/fcatalog/access/ecatalogt.jsp?Dir=473&callmode=normal&catimage=&eclang=ko&start=18&um=s',
  },
  ppe: {
    title: '안전한 보호구 착용 길잡이',
    url: 'https://miis.kosha.or.kr/oshci/info/viewDataInfo.do?bbsNo=2608&bbsType=B32',
  },
  musculoskeletal: {
    title: '직업건강 가이드라인 — 근골격계질환 예방',
    url: 'https://kosha.or.kr/kosha/data/musculoskeletalPreventionData_A.do?articleNo=423772&attachNo=239316&mode=download',
  },
  emergency: {
    title: '사업장 내 근로자 작업중지 운영에 관한 연구 — 비상대응 절차 예시',
    url: 'https://oshri.kosha.or.kr/oshri/publication/researchReportSearch.do?articleNo=448513&attachNo=253414&mode=download',
  },
  weather: {
    title: '안전보건 정보 — 태풍·강풍 대비 건설현장 안전수칙',
    url: 'https://www.kosha.or.kr/ebook/fcatalog/access/ecatalogt.jsp?Dir=620&callmode=normal&catimage=&eclang=ko&start=50&um=s',
  },
} as const;

const field = (
  id: string,
  label: string,
  type: ContentFieldType,
  order: number,
  options?: string[],
  required = false,
  placeholder?: string,
): ContentFieldDefinition => ({
  id,
  label,
  type,
  required,
  order,
  ...(placeholder ? { placeholder } : {}),
  ...(options?.length ? { options: [...options] } : {}),
});

const checks = (
  prefix: string,
  labels: readonly string[],
  notePlaceholder: string,
): ContentFieldDefinition[] => [
  ...labels.map((label, index) =>
    field(`${prefix}-${index + 1}`, label, 'boolean', index, undefined, true),
  ),
  field(
    `${prefix}-note`,
    '조치·특이사항',
    'textarea',
    labels.length,
    undefined,
    false,
    notePlaceholder,
  ),
];

const routineFields: ContentFieldDefinition[] = [
  field('ppe-worn', '보호구 착용', 'boolean', 0, undefined, true),
  field('equipment-checked', '장비·공구 상태', 'boolean', 1, undefined, true),
  field('area-organized', '작업구역 정리', 'boolean', 2, undefined, true),
  field('passage-secured', '통로·비상구 확보', 'boolean', 3, undefined, true),
  field(
    'emergency-contact-shared',
    '비상연락망 공유',
    'boolean',
    4,
    undefined,
    true,
  ),
];

const liftingFields = checks(
  'lifting',
  [
    '작업계획·하중·줄걸이 상태 확인',
    '유도자와 신호방법을 작업자에게 공유',
    '낙하·회전·끼임 위험구역 출입 통제',
  ],
  '하중, 유도자, 출입통제 또는 개선 조치를 기록',
);

const fallFields = checks(
  'fall',
  [
    '개구부·단부의 덮개·난간·표지 상태 확인',
    '작업발판·안전대 부착설비 상태 확인',
    '낙하물 위험구역 통제와 하부작업 금지 확인',
  ],
  '보완한 방호조치, 작업중지 또는 특이사항을 기록',
);

const hotWorkFields = checks(
  'hot-work',
  [
    '가연물 제거·불티 차폐 상태 확인',
    '소화설비·비상구·경보수단 위치 확인',
    '화재감시·불티 감시 역할과 작업 후 확인 공유',
  ],
  '화기작업 위치, 감시자, 소화설비 또는 추가 조치를 기록',
);

const confinedSpaceFields = checks(
  'confined-space',
  [
    '출입 전 산소·유해가스 측정 여부 확인',
    '작업 전·중 환기 계획과 설비 상태 확인',
    '감시인·출입통제·통신·구조절차 확인',
  ],
  '측정·환기·감시·구조 관련 특이사항을 기록',
);

const electricalFields = checks(
  'electrical',
  [
    '전원 차단·잠금·표지 필요 여부 확인',
    '전선·플러그·충전부 손상 여부 확인',
    '접지·누전차단기·분전반 상태 확인',
  ],
  '사용 장비, 불량품 격리 또는 전기 담당자 조치를 기록',
);

const excavationFields = checks(
  'excavation',
  [
    '법면·흙막이·지반의 이상 유무 확인',
    '굴착 단부 난간·안전 통로 상태 확인',
    '장비 회전반경·후진구간 출입 통제 확인',
  ],
  '토질·우수·균열 등 이상과 조치 내용을 기록',
);

const briefingFields: ContentFieldDefinition[] = [
  field(
    'topic',
    '브리핑 주제',
    'textarea',
    0,
    undefined,
    true,
    '오늘 작업과 관련된 핵심 주제',
  ),
  field(
    'keyPoints',
    '핵심 전달사항',
    'textarea',
    1,
    undefined,
    true,
    '반드시 지켜야 할 안전수칙',
  ),
  field(
    'procedureChanges',
    '절차·변경사항',
    'textarea',
    2,
    undefined,
    false,
    '작업순서·공정·인원·장비의 변경 내용',
  ),
  field(
    'incidents',
    '사고·아차사고',
    'textarea',
    3,
    undefined,
    false,
    '최근 사례나 오늘 공유할 위험 상황',
  ),
  field(
    'comments',
    '의견·특이사항',
    'textarea',
    4,
    undefined,
    false,
    '작업자의 질문·제안·특이사항',
  ),
  field(
    'understanding',
    '이해도 확인',
    'textarea',
    5,
    undefined,
    false,
    '질문 여부와 재설명한 내용을 기록',
  ),
];

const stretchingFields: ContentFieldDefinition[] = [
  field('stretching-completed', '스트레칭 완료', 'boolean', 0, undefined, true),
  field(
    'stretching-stop-guidance',
    '통증·어지럼 시 중단 안내',
    'boolean',
    1,
    undefined,
    true,
  ),
];

const educationFields: ContentFieldDefinition[] = [
  field('education-completed', '교육 실시', 'boolean', 0, undefined, true),
  field(
    'education-topic',
    '교육 주제',
    'textarea',
    1,
    undefined,
    false,
    '예: 안전모 턱끈·안전화·보안경을 작업별로 확인',
  ),
  field(
    'education-key-points',
    '교육 핵심내용',
    'textarea',
    2,
    undefined,
    false,
    '예: 손상 보호구는 교체 후 착용, 서로 바꿔 쓰지 않음',
  ),
  field(
    'understanding',
    '이해도 확인',
    'textarea',
    3,
    undefined,
    false,
    '질문 여부와 재설명한 내용을 기록',
  ),
];

const newWorkerFields = checks(
  'new-worker',
  [
    '작업 범위·작업순서·금지행동을 안내',
    '위험구역·대피장소·비상연락 방법을 안내',
    '질문·시범·되묻기로 이해 여부를 확인',
  ],
  '신규·변경 인원, 교육 내용 또는 재교육 필요사항을 기록',
);

const processChangeFields = checks(
  'process-change',
  [
    '오늘 공정·인원·장비·동선의 변경사항 공유',
    '변경으로 생긴 위험요인과 통제대책 공유',
    '작업 순서·신호·작업구역을 다시 확인',
  ],
  '변경사항과 적용한 통제대책을 기록',
);

const manualHandlingFields = checks(
  'manual-handling',
  [
    '중량·형상·이동경로를 들기 전에 확인',
    '보조기구·2인 운반·분할 운반 필요 여부 확인',
    '들고 비틀기·급하게 내리기·시야 가림을 피함',
  ],
  '운반 대상, 보조기구 또는 인원 배치를 기록',
);

const recoveryFields = checks(
  'recovery',
  [
    '반복·쪼그림·머리 위 작업을 작업 전 확인',
    '작업순환·짧은 휴식·자세 변경 방법을 공유',
    '저림·통증·힘 빠짐을 즉시 보고하도록 안내',
  ],
  '부담작업, 휴식·작업순환 또는 건강상 특이사항을 기록',
);

const emergencyFields: ContentFieldDefinition[] = [
  field(
    'emergency-plan-shared',
    '비상대응 계획 공유',
    'boolean',
    0,
    undefined,
    true,
  ),
  field(
    'emergency-response-note',
    '대응 메모',
    'textarea',
    1,
    undefined,
    false,
    '대피장소·연락체계·역할을 기록',
  ),
];

const rescueFields = checks(
  'rescue',
  [
    '구조 전 전원·유해가스·낙하물 등 2차 위험 차단',
    '무리한 단독 진입 대신 119·현장 비상체계에 신고',
    '구조자 보호구·구조장비·지휘체계를 확인',
  ],
  '사고 유형, 신고 시각, 통제·구조 조치 또는 인계 내용을 기록',
);

const weatherFields = checks(
  'weather',
  [
    '기상 정보와 강풍·우천·낙뢰 가능성을 작업 전 확인',
    '비계·자재·표지판·장비의 결속·고정 상태 확인',
    '작업중지 기준·대피장소·재개 전 점검 절차 공유',
  ],
  '기상 변화, 중지·대피·재개 판단 또는 보강 조치를 기록',
);

const seed: ContentItem[] = [
  {
    id: 'r1',
    builtinKey: 'r1',
    presetLabel: '안전보호구 점검',
    category: '루틴점검',
    title: '작업 전 5분 안전점검',
    summary:
      '보호구 착용, 장비 상태, 작업구역 정리, 통로 확보, 비상연락망을 순서대로 확인합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.tbm.title,
    sourceUrl: SOURCES.tbm.url,
    disclaimer: DISCLAIMER,
    guide: [
      {
        title: '시작 전',
        items: [
          '오늘 작업·작업자·작업구역이 맞는지 서로 확인합니다.',
          '안전모·안전화 등 작업에 맞는 보호구의 손상과 착용 상태를 봅니다.',
        ],
      },
      {
        title: '작업구역',
        items: [
          '공구·자재는 넘어짐이나 낙하가 없도록 정리하고 통로를 비웁니다.',
          '장비의 이상, 방호장치 해제, 누유·파손을 발견하면 사용하지 않습니다.',
        ],
      },
      {
        title: '멈춤 기준',
        items: [
          '통로·비상구가 막혔거나 위험을 통제할 수 없으면 작업을 시작하지 않습니다.',
          '비상 연락·대피 방법을 모르면 리더에게 확인한 뒤 작업합니다.',
        ],
      },
    ],
    fields: routineFields,
    origin: 'builtin',
  },
  {
    id: 't1',
    builtinKey: 't1',
    category: 'TBM 주제',
    title: '중량물 취급과 협착 예방',
    summary:
      '유도자와 신호를 통일하고, 하중·줄걸이·지반을 확인한 뒤 낙하·회전·끼임 위험구역을 통제합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.riskAssessment.title,
    sourceUrl: SOURCES.riskAssessment.url,
    disclaimer: DISCLAIMER,
    guide: [
      {
        title: '작업 전',
        items: [
          '중량물의 무게·무게중심·이동경로와 줄걸이 상태를 확인합니다.',
          '지반과 장비 설치 상태를 확인하고, 작업계획과 다른 조건이면 다시 판단합니다.',
        ],
      },
      {
        title: '작업 중',
        items: [
          '유도자는 한 명으로 정하고, 신호를 모르면 즉시 멈춥니다.',
          '매달린 하중 아래와 장비 회전·끼임 구역에는 들어가지 않습니다.',
        ],
      },
      {
        title: '이상 시',
        items: [
          '줄걸이 풀림, 흔들림, 장비 이상, 시야 불량이 있으면 하중을 안전하게 내리고 작업을 중지합니다.',
        ],
      },
    ],
    fields: liftingFields,
    origin: 'builtin',
  },
  {
    id: 't2',
    builtinKey: 't2',
    category: 'TBM 주제',
    title: '추락·개구부·고소작업 예방',
    summary:
      '작업발판과 난간·개구부 방호를 먼저 확인하고, 안전대 부착설비와 낙하물 통제를 갖춘 뒤 작업합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.fall.title,
    sourceUrl: SOURCES.fall.url,
    disclaimer: DISCLAIMER,
    guide: [
      {
        title: '작업 전',
        items: [
          '개구부 덮개·난간·표지는 사람이 밟거나 충격을 받아도 안전한지 확인합니다.',
          '작업발판의 고정, 통로, 난간과 안전대 부착설비를 확인합니다.',
        ],
      },
      {
        title: '작업 중',
        items: [
          '사다리·비계·고소작업대는 임의 개조하거나 난간을 해제하지 않습니다.',
          '공구와 자재는 떨어지지 않게 관리하고 하부 출입을 통제합니다.',
        ],
      },
      {
        title: '이상 시',
        items: [
          '발판 흔들림, 난간·덮개 손상, 안전대 걸이점 부재가 있으면 즉시 내려와 조치합니다.',
        ],
      },
    ],
    fields: fallFields,
    origin: 'builtin',
  },
  {
    id: 't3',
    builtinKey: 't3',
    category: 'TBM 주제',
    title: '화기작업·화재 예방',
    summary:
      '용접·용단 등 화기작업 전 가연물을 제거·차폐하고, 소화설비·대피로·화재감시 역할을 확인합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.hotWork.title,
    sourceUrl: SOURCES.hotWork.url,
    disclaimer:
      '현장 화기작업 허가·감시 기준과 비상대응 절차를 우선 적용하세요.',
    guide: [
      {
        title: '작업 전',
        items: [
          '불티가 닿을 수 있는 가연물·개구부·틈을 확인하고 제거 또는 차폐합니다.',
          '즉시 쓸 수 있는 소화설비와 비상구·대피경로를 확인합니다.',
        ],
      },
      {
        title: '작업 중',
        items: [
          '화재감시 역할은 다른 일을 겸하지 않고 불티·연기·착화를 계속 살핍니다.',
          '가스통·호스·전선의 손상이나 누설이 의심되면 밸브와 전원을 안전하게 차단하고 알립니다.',
        ],
      },
      {
        title: '작업 후',
        items: [
          '불티가 떨어진 주변과 은폐된 공간까지 재확인하고, 현장 기준에 따른 감시를 마친 뒤 종료합니다.',
        ],
      },
    ],
    fields: hotWorkFields,
    origin: 'builtin',
  },
  {
    id: 't4',
    builtinKey: 't4',
    category: 'TBM 주제',
    title: '밀폐공간 질식 예방',
    summary:
      '출입 전 산소·유해가스를 측정하고 환기·감시·출입통제·구조계획을 갖춘 뒤 작업합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.confinedSpace.title,
    sourceUrl: SOURCES.confinedSpace.url,
    disclaimer:
      '측정·환기·감시·구조조치가 갖춰지지 않은 밀폐공간에는 들어가지 마세요. 구조를 위한 무리한 단독 진입도 금지합니다.',
    guide: [
      {
        title: '출입 전',
        items: [
          '출입구·작업 장소를 밀폐공간으로 판단했으면 산소와 유해가스를 측정합니다.',
          '적정 공기가 확인될 때까지 충분히 환기하고 출입을 통제합니다.',
        ],
      },
      {
        title: '작업 중',
        items: [
          '외부 감시인과 통신수단을 두고, 작업 중에도 환기·측정·인원 상태를 확인합니다.',
          '두통·어지럼·호흡곤란·이상 냄새가 있으면 즉시 밖으로 나와 알립니다.',
        ],
      },
      {
        title: '구조',
        items: [
          '재해자를 보고도 보호장비 없이 따라 들어가지 말고, 현장 구조계획과 119에 따라 구조합니다.',
        ],
      },
    ],
    fields: confinedSpaceFields,
    origin: 'builtin',
  },
  {
    id: 't5',
    builtinKey: 't5',
    category: 'TBM 주제',
    title: '가설전기·전동공구 감전 예방',
    summary:
      '전원·전선·플러그·충전부와 접지·누전차단기 상태를 확인하고, 정비 전에는 전원 차단과 잠금·표지를 검토합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.electricity.title,
    sourceUrl: SOURCES.electricity.url,
    disclaimer:
      '전기 설비의 점검·수리는 권한 있는 담당자와 현장 절차에 따라 진행하세요.',
    guide: [
      {
        title: '사용 전',
        items: [
          '전선 피복, 플러그, 접속부, 공구 외함의 파손·노출·젖음 여부를 확인합니다.',
          '분전반은 닫힌 상태로 관리하고 접지와 누전차단기 상태를 확인합니다.',
        ],
      },
      {
        title: '사용 중',
        items: [
          '젖은 손·장갑으로 전기기기를 만지지 않고, 전선이 통로·물웅덩이·날카로운 모서리를 지나지 않게 합니다.',
          '차단기 반복 작동, 탄 냄새, 발열, 감전감이 있으면 즉시 사용을 멈춥니다.',
        ],
      },
      {
        title: '정비',
        items: [
          '정비·청소 전에는 전원을 차단하고 불시 투입을 막는 잠금·표지 절차를 확인합니다.',
        ],
      },
    ],
    fields: electricalFields,
    origin: 'builtin',
  },
  {
    id: 't6',
    builtinKey: 't6',
    category: 'TBM 주제',
    title: '굴착·흙막이 붕괴 예방',
    summary:
      '법면·흙막이·지반과 굴착 단부를 확인하고, 장비 회전·후진 구간을 통제한 뒤 작업합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.excavation.title,
    sourceUrl: SOURCES.excavation.url,
    disclaimer:
      '균열·침하·토사 유실·우수 유입 등 붕괴 징후가 있으면 즉시 출입을 통제하고 책임자에게 알리세요.',
    guide: [
      {
        title: '작업 전',
        items: [
          '법면·흙막이·버팀대와 지반의 균열·침하·토사 유실을 확인합니다.',
          '굴착 단부의 난간, 안전한 출입통로와 장비 이동경로를 확인합니다.',
        ],
      },
      {
        title: '작업 중',
        items: [
          '굴착기 회전반경·후진구간·버킷 아래에는 출입하지 않습니다.',
          '토사 적치와 장비 접근으로 단부에 과도한 하중이 생기지 않게 합니다.',
        ],
      },
      {
        title: '이상 시',
        items: [
          '우천, 진동, 균열, 흙막이 변형이 보이면 굴착부에서 나와 출입을 막고 재점검합니다.',
        ],
      },
    ],
    fields: excavationFields,
    origin: 'builtin',
  },
  {
    id: 'e1',
    builtinKey: 'e1',
    presetLabel: '안전보건교육',
    category: '교육',
    title: '개인보호구 올바른 착용',
    summary:
      '작업에 맞는 보호구를 선택하고 손상·유효기간을 확인한 뒤 올바르게 착용합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.ppe.title,
    sourceUrl: SOURCES.ppe.url,
    disclaimer: DISCLAIMER,
    guide: [
      {
        title: '선택',
        items: [
          '안전모·안전화만으로 충분한지, 비산물·분진·소음·절단·추락 위험을 함께 확인합니다.',
          '작업에 맞지 않는 보호구나 서로 다른 용도의 필터·장갑을 임의로 대신 사용하지 않습니다.',
        ],
      },
      {
        title: '착용·점검',
        items: [
          '안전모는 턱끈을 조이고, 안전대·호흡보호구는 밀착과 연결 상태를 확인합니다.',
          '균열·오염·찢김·변형·유효기간 경과가 있으면 착용하지 말고 교체합니다.',
        ],
      },
      {
        title: '관리',
        items: [
          '공용 보호구는 현장 기준에 따라 세척·보관하고, 개인 보호구는 손상 여부를 매일 확인합니다.',
        ],
      },
    ],
    fields: educationFields,
    origin: 'builtin',
  },
  {
    id: 'e3',
    builtinKey: 'e3',
    category: '교육',
    title: '신규·변경 작업자 작업 전 교육',
    summary:
      '신규 투입자와 공정·장비가 바뀐 작업자에게 작업순서, 금지행동, 위험구역과 비상대응을 짧고 분명하게 안내합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.tbm.title,
    sourceUrl: SOURCES.tbm.url,
    disclaimer:
      '현장에 필요한 법정·특별 안전보건교육을 이 카드가 대신하지는 않습니다.',
    guide: [
      {
        title: '대상 확인',
        items: [
          '처음 투입된 사람, 작업 위치·장비·공정이 바뀐 사람을 먼저 확인합니다.',
          '언어·경험 차이로 이해가 어려운 경우 그림·시범·통역 등 현장 방법을 함께 사용합니다.',
        ],
      },
      {
        title: '반드시 알릴 내용',
        items: [
          '오늘 작업순서, 접근 금지구역, 보호구, 신호·유도자, 대피장소와 보고 방법을 안내합니다.',
          '모르거나 위험하면 혼자 판단하지 말고 작업을 멈추고 질문하도록 안내합니다.',
        ],
      },
      {
        title: '이해 확인',
        items: [
          '설명만 하지 말고 작업자에게 핵심 수칙을 되말하게 하거나 시범으로 확인합니다.',
        ],
      },
    ],
    fields: newWorkerFields,
    origin: 'builtin',
  },
  {
    id: 'e4',
    builtinKey: 'e4',
    category: '교육',
    title: '공정별 작업방법·변경사항 공유',
    summary:
      '당일 공정·인원·장비·동선의 변화를 먼저 공유하고, 그로 인해 달라진 위험과 통제대책을 작업자와 확인합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.riskAssessment.title,
    sourceUrl: SOURCES.riskAssessment.url,
    disclaimer: DISCLAIMER,
    guide: [
      {
        title: '변경 파악',
        items: [
          '동시작업, 장비 반입, 작업장 이동, 공정 순서 변경, 신규 자재·화학물질을 확인합니다.',
          '어제와 같은 작업이라도 날씨·조도·통로·인원 변화가 있는지 살핍니다.',
        ],
      },
      {
        title: '공유 방법',
        items: [
          '변경된 위험요인, 작업 순서, 신호와 통제구역을 현장에서 가리키며 설명합니다.',
          '작업자의 제안·아차사고를 듣고 즉시 조치할 수 있는 내용은 작업 전에 반영합니다.',
        ],
      },
      {
        title: '기록',
        items: [
          '오늘 바뀐 내용과 누가 무엇을 확인했는지 짧게 남겨 다음 작업에도 이어갑니다.',
        ],
      },
    ],
    fields: processChangeFields,
    origin: 'builtin',
  },
  {
    id: 'm1',
    builtinKey: 'm1',
    presetLabel: '작업전스트레칭',
    category: '근골격계 예방체조',
    title: '작업 전 스트레칭 3분',
    summary:
      '목·어깨·허리·무릎을 무리 없이 움직이고 통증이 있으면 중지합니다. 의료적 처치를 대신하지 않습니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.musculoskeletal.title,
    sourceUrl: SOURCES.musculoskeletal.url,
    disclaimer: '통증·질환이 있으면 무리하지 말고 의료진의 안내를 우선하세요.',
    guide: [
      {
        title: '준비',
        items: [
          '추운 상태에서 반동을 주지 말고 호흡을 편하게 하며 가볍게 시작합니다.',
          '목·어깨·허리·손목·무릎처럼 오늘 많이 쓸 부위를 중심으로 합니다.',
        ],
      },
      {
        title: '실시',
        items: [
          '당기거나 늘릴 때 통증이 없는 범위에서 천천히 움직이고, 억지로 끝 범위까지 밀지 않습니다.',
          '동료와 부딪히지 않도록 여유 공간을 확보하고 안전한 자세에서 실시합니다.',
        ],
      },
      {
        title: '중단',
        items: [
          '날카로운 통증, 어지럼, 저림, 호흡 불편이 있으면 즉시 멈추고 책임자에게 알립니다.',
        ],
      },
    ],
    fields: stretchingFields,
    origin: 'builtin',
  },
  {
    id: 'm2',
    builtinKey: 'm2',
    category: '근골격계 예방체조',
    title: '중량물 인력운반·불편자세 예방',
    summary:
      '들기 전 중량·형상·이동경로를 확인하고, 보조기구·2인 운반·분할 운반을 우선 검토해 허리 비틀림과 손발 끼임을 줄입니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.musculoskeletal.title,
    sourceUrl: SOURCES.musculoskeletal.url,
    disclaimer:
      '무리한 인력운반을 강행하지 말고 보조기구·인원 추가·작업방법 변경을 먼저 요청하세요.',
    guide: [
      {
        title: '들기 전',
        items: [
          '무게만 보지 말고 크기·잡을 곳·날카로운 모서리·뜨거움·시야 가림과 이동경로를 함께 확인합니다.',
          '무겁거나 불안정하면 운반보조기구, 2인 운반, 분할 운반을 먼저 검토합니다.',
        ],
      },
      {
        title: '운반 중',
        items: [
          '물체를 몸 가까이에 두고 급하게 들거나 허리를 비틀지 않습니다.',
          '내려놓을 위치와 손발 끼임 지점을 먼저 정하고, 동료와 같은 신호로 움직입니다.',
        ],
      },
      {
        title: '이상 시',
        items: [
          '통증·힘 빠짐·시야 불량이 있으면 즉시 내려놓고 도움을 요청합니다.',
        ],
      },
    ],
    fields: manualHandlingFields,
    origin: 'builtin',
  },
  {
    id: 'm3',
    builtinKey: 'm3',
    category: '근골격계 예방체조',
    title: '반복작업·작업휴식 순환',
    summary:
      '반복·쪼그림·머리 위 작업을 미리 찾아 자세와 작업순서를 바꾸고, 짧은 휴식과 증상 보고를 작업계획에 포함합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.musculoskeletal.title,
    sourceUrl: SOURCES.musculoskeletal.url,
    disclaimer:
      '증상이 계속되거나 악화하면 개인 판단으로 버티지 말고 현장 보건관리·의료진의 안내를 받으세요.',
    guide: [
      {
        title: '부담작업 찾기',
        items: [
          '같은 동작 반복, 무릎·허리를 굽힌 자세, 머리 위 팔 작업, 강한 힘이 필요한 작업을 작업 전에 찾습니다.',
          '작업대 높이·자재 위치·공구 손잡이를 조정할 수 있는지 먼저 확인합니다.',
        ],
      },
      {
        title: '부담 줄이기',
        items: [
          '한 사람이 같은 자세를 오래 유지하지 않도록 작업을 바꾸거나 짧은 휴식을 계획합니다.',
          '통증이 생기기 전에 자세를 바꾸고, 부담작업은 동료·리더에게 공유합니다.',
        ],
      },
      {
        title: '보고',
        items: [
          '저림·감각 이상·반복되는 통증·힘 빠짐은 즉시 보고해 작업방법을 조정합니다.',
        ],
      },
    ],
    fields: recoveryFields,
    origin: 'builtin',
  },
  {
    id: 'e2',
    builtinKey: 'e2',
    presetLabel: '긴급상황 발생시 대응',
    category: '비상대응',
    title: '화재·부상 발생 시 초기 대응',
    summary:
      '작업을 중지하고 주변에 알린 뒤 119 신고, 대피, 응급조치 순으로 대응하며 현장 지휘에 따릅니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.emergency.title,
    sourceUrl: SOURCES.emergency.url,
    disclaimer: '응급상황에서는 119와 사업장 비상대응 절차를 우선 따르세요.',
    guide: [
      {
        title: '초기 행동',
        items: [
          '위험을 발견하면 작업을 멈추고 주변 사람에게 큰 소리·경보 등으로 알립니다.',
          '화재·붕괴·낙하 등 2차 위험이 있는 장소에서는 먼저 안전한 곳으로 대피합니다.',
        ],
      },
      {
        title: '신고·대피',
        items: [
          '119와 현장 비상연락망에 현장 위치, 사고 유형, 부상자 수, 남은 위험을 알립니다.',
          '현장 지휘에 따라 집결지로 이동하고, 무단 복귀하지 않습니다.',
        ],
      },
      {
        title: '응급조치',
        items: [
          '자신의 안전이 확보된 범위에서만 응급조치하고, 전문 구조 인력에게 정확히 인계합니다.',
        ],
      },
    ],
    fields: emergencyFields,
    origin: 'builtin',
  },
  {
    id: 'em1',
    builtinKey: 'em1',
    category: '비상대응',
    title: '감전·질식 사고의 2차 사고 방지',
    summary:
      '감전·질식 의심 사고에서는 먼저 전원·유해가스 등 원인을 통제하고, 보호장비 없는 단독 구조 대신 신고·구조체계를 가동합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.confinedSpace.title,
    sourceUrl: SOURCES.confinedSpace.url,
    disclaimer:
      '감전원·유해가스가 남은 상태에서 재해자에게 접촉하거나 밀폐공간에 들어가면 구조자도 재해를 입을 수 있습니다.',
    guide: [
      {
        title: '감전 의심 시',
        items: [
          '직접 만지기 전에 전원을 차단하거나 전기 담당자에게 차단을 요청합니다.',
          '전원 차단이 확인되지 않으면 접근을 통제하고 119와 현장 비상체계에 신고합니다.',
        ],
      },
      {
        title: '질식 의심 시',
        items: [
          '보호장비 없이 내부에 따라 들어가지 말고, 출입을 막고 구조계획에 따라 도움을 요청합니다.',
          '외부 감시인과 구조자는 유해가스·산소 부족·추락 위험을 함께 통제합니다.',
        ],
      },
      {
        title: '공통',
        items: [
          '사고 장소·시간·위험요인과 조치 내용을 구조 인력에게 정확히 전달합니다.',
        ],
      },
    ],
    fields: rescueFields,
    origin: 'builtin',
  },
  {
    id: 'em2',
    builtinKey: 'em2',
    category: '비상대응',
    title: '강풍·우천·낙뢰 시 작업중지와 대피',
    summary:
      '기상 변화에 맞춰 고소·양중·전기 작업의 중지 기준을 공유하고, 자재·비계·장비를 결속한 뒤 안전한 곳으로 대피합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.weather.title,
    sourceUrl: SOURCES.weather.url,
    disclaimer:
      '현장 작업중지 기준과 기상특보, 장비 제조사·작업계획 기준을 함께 확인하세요.',
    guide: [
      {
        title: '작업 전·중',
        items: [
          '강풍·우천·낙뢰 예보와 현장 기상 변화를 확인하고 고소·양중·전기 작업 영향을 판단합니다.',
          '바람에 날릴 수 있는 자재·표지판·공구와 비계·보호망·장비의 고정 상태를 확인합니다.',
        ],
      },
      {
        title: '중지·대피',
        items: [
          '시야 불량, 미끄럼, 장비 흔들림, 낙뢰 위험이 있으면 작업을 멈추고 지휘에 따라 대피합니다.',
          '대피 중에는 크레인·비계·가설전기 등 위험 시설 주변을 피합니다.',
        ],
      },
      {
        title: '재개',
        items: [
          '기상 회복 뒤에도 구조물·지반·전기설비·보호시설 이상 유무를 점검한 뒤 재개합니다.',
        ],
      },
    ],
    fields: weatherFields,
    origin: 'builtin',
  },
  {
    id: 'b1',
    builtinKey: 'b1',
    presetLabel: 'TBM 점검·브리핑',
    category: 'TBM 주제',
    title: 'TBM 점검·브리핑',
    summary:
      '오늘 작업의 주제와 핵심 전달사항, 절차 변경, 사고·아차사고, 의견과 이해도를 기록합니다.',
    reviewDate: REVIEWED,
    version: DEFAULT_VERSION,
    sourceOrg: KOSHA,
    sourceTitle: SOURCES.tbm.title,
    sourceUrl: SOURCES.tbm.url,
    disclaimer: DISCLAIMER,
    guide: [
      {
        title: '1. 오늘 무엇을 하는가',
        items: [
          '작업 위치·순서·사용 장비·동시작업을 한 문장으로 설명합니다.',
          '어제와 달라진 인원·동선·자재·기상 조건을 먼저 말합니다.',
        ],
      },
      {
        title: '2. 가장 큰 위험 한 가지',
        items: [
          '오늘 사고로 이어질 가능성이 가장 큰 위험과 “누가, 어디에서, 어떻게” 통제할지를 정합니다.',
          '조치가 끝나지 않은 위험은 기록만 하지 말고 작업 전 해결하거나 작업을 멈춥니다.',
        ],
      },
      {
        title: '3. 이해와 마무리',
        items: [
          '아차사고·질문·작업자의 제안을 듣고, 핵심 수칙을 되묻거나 시범으로 확인합니다.',
          '작업 후에는 정한 대책이 실제로 작동했는지 짧게 확인합니다.',
        ],
      },
    ],
    fields: briefingFields,
    origin: 'builtin',
  },
];

/** Deep-freeze only the seed; custom library items remain editable clones. */
const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>))
      deepFreeze(child);
  }
  return value;
};

// Seasonal cards (2026.10). Thresholds change by notice and season, so the
// cards record the measured value and point to the official text instead of
// fixing numbers.
const seasonalFields = (
  prefix: string,
  measureLabel: string,
  measurePlaceholder: string,
  labels: readonly string[],
  notePlaceholder: string,
): ContentFieldDefinition[] => [
  field(`${prefix}-measure`, measureLabel, 'text', 0, undefined, false, measurePlaceholder),
  ...labels.map((label, index) =>
    field(`${prefix}-${index + 1}`, label, 'boolean', index + 1, undefined, true),
  ),
  field(`${prefix}-note`, '조치·특이사항', 'textarea', labels.length + 1, undefined, false, notePlaceholder),
];
const SEASONAL_DISCLAIMER =
  '체감온도·특보 단계별 휴식, 작업시간 조정, 작업중지 기준과 법정 의무는 출처 원문과 최신 고시를 확인해 적용하세요. 증상에 대한 의학적 판단은 119와 의료진의 안내를 따르세요.';
const seasonal: ContentItem[] = [
  {
    id: 'season-heat',
    builtinKey: 'season-heat',
    presetLabel: '폭염',
    category: 'TBM 주제',
    title: '폭염 온열질환 예방',
    summary:
      '체감온도와 폭염특보를 확인하고 물·그늘·휴식·보냉장구와 이상 시 대응을 작업 전에 공유합니다.',
    reviewDate: '2026.10',
    version: '1.0',
    sourceOrg: '고용노동부',
    sourceTitle:
      '2026년 폭염 대비 노동자 건강보호 대책(2026.5.13 보도자료) · 폭염 대비 온열질환 예방을 위한 사업장 대응지침(2025.7.15)',
    sourceUrl: 'https://www.moel.go.kr/news/enews/report/enewsView.do?news_seq=19380',
    disclaimer: SEASONAL_DISCLAIMER,
    guide: [
      {
        title: '작업 전',
        items: [
          '작업장소의 체감온도와 폭염특보를 확인하고, 사업장 기준에 따른 휴식 시간과 작업시간 조정 여부를 공유합니다.',
          '시원한 물을 충분히 준비하고 작업장소 가까이 그늘이나 냉방이 되는 휴식장소를 확보합니다.',
          '신규 배치자·고령자·기저질환자 등 더위에 약한 작업자를 확인하고 서로 살필 짝을 정합니다.',
        ],
      },
      {
        title: '작업 중',
        items: [
          '갈증이 없어도 물을 자주 마시고, 정해진 휴식은 그늘이나 냉방 휴식장소에서 실제로 취합니다.',
          '지급된 냉각조끼 등 보냉장구를 착용하고 가장 더운 시간대의 무리한 작업을 피합니다.',
        ],
      },
      {
        title: '이상 시',
        items: [
          '어지러움·두통·메스꺼움·근육경련 등을 느끼거나 보이면 즉시 작업을 멈추고 시원한 곳에서 쉬게 한 뒤 책임자에게 알립니다.',
          '의식이 흐리거나 반응이 없으면 즉시 119에 신고하고 안내에 따릅니다.',
        ],
      },
    ],
    fields: seasonalFields(
      'season-heat',
      '작업장소 체감온도(측정값·시각)',
      '측정값과 측정 시각을 적어 주세요',
      ['물·그늘(휴식장소) 확보', '휴식·작업시간 조정 계획 공유', '더위 취약자 확인·이상 시 보고방법 공유'],
      '휴식 부여, 작업시간 조정, 보냉장구 지급 등 실제 조치를 기록',
    ),
    origin: 'builtin',
  },
  {
    id: 'season-cold',
    builtinKey: 'season-cold',
    presetLabel: '한파',
    category: 'TBM 주제',
    title: '한파 한랭질환 예방',
    summary:
      '기온과 한파특보를 확인하고 따뜻한 옷·물·쉼터, 작업시간 조정과 이상 시 대응을 작업 전에 공유합니다.',
    reviewDate: '2026.10',
    version: '1.0',
    sourceOrg: '고용노동부',
    sourceTitle:
      '한파 대비 노동자 건강보호 대책·한파안전 5대 기본수칙(2025.11.19 정책브리핑)',
    sourceUrl: 'https://www.korea.kr/news/policyNewsView.do?newsId=148954862',
    disclaimer: SEASONAL_DISCLAIMER,
    guide: [
      {
        title: '작업 전',
        items: [
          '기온·한파특보와 바람을 확인하고, 사업장 기준에 따른 작업시간 조정이나 단축 여부를 공유합니다.',
          '방한모·장갑과 보온·방수 기능이 있는 신발 등 방한 장구를 확인합니다.',
          '작업장소 가까이 따뜻한 쉼터와 따뜻한 물을 준비합니다.',
        ],
      },
      {
        title: '작업 중',
        items: [
          '젖은 옷과 장갑은 바로 갈아입고, 정해진 휴식은 따뜻한 쉼터에서 취합니다.',
          '결빙 구간의 미끄럼과 손발 감각 저하에 주의하고 서로 살핍니다.',
        ],
      },
      {
        title: '이상 시',
        items: [
          '심한 떨림이나 손발 감각 이상을 느끼거나 보이면 작업을 멈추고 따뜻한 곳으로 옮긴 뒤 책임자에게 알립니다.',
          '호흡이 없거나 의식을 잃으면 즉시 119에 신고합니다.',
        ],
      },
    ],
    fields: seasonalFields(
      'season-cold',
      '기온·체감온도(측정값·시각)',
      '측정값과 측정 시각을 적어 주세요',
      ['방한 장구(모자·장갑·신발) 착용 확인', '따뜻한 물·쉼터 확보', '작업시간 조정 계획·이상 시 연락방법 공유'],
      '쉼터 위치, 작업시간 조정, 방한 장구 지급 등 실제 조치를 기록',
    ),
    origin: 'builtin',
  },
];

export const DEFAULT_CONTENT: readonly ContentItem[] = deepFreeze(
  [...seed, ...CONTENT_EXPANSION, ...seasonal],
) as readonly ContentItem[];
/** Backwards-compatible alias used by older app code. */
export const CONTENT = DEFAULT_CONTENT;

/** Return an editable, detached copy of a content item. */
export function cloneContentItem(item: ContentItem): ContentItem {
  return {
    ...item,
    guide: item.guide?.map((section) => ({
      ...section,
      items: [...section.items],
    })),
    fields: item.fields?.map((definition) => ({
      ...definition,
      options: definition.options ? [...definition.options] : undefined,
    })),
  };
}

/** Short alias kept for callers that used a generic clone helper. */
export const cloneContent = cloneContentItem;

/** Create null/empty responses for a newly selected content card. */
export function getDefaultContentResponses(
  item: Pick<ContentItem, 'fields'>,
): Record<string, ContentFieldValue> {
  return Object.fromEntries(
    (item.fields ?? []).map((definition) => [
      definition.id,
      definition.type === 'boolean' ? null : '',
    ]),
  ) as Record<string, ContentFieldValue>;
}

/** Backwards/ergonomic alias for the response helper. */
export const createDefaultResponses = getDefaultContentResponses;
