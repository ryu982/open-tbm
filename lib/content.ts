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
const REVIEWED = '2026.08';
const DISCLAIMER = '현장 여건과 최신 법령을 확인한 뒤 적용하세요.';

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
    '오늘 다룬 안전보건교육 주제',
  ),
  field(
    'education-key-points',
    '교육 핵심내용',
    'textarea',
    2,
    undefined,
    false,
    '반드시 지켜야 할 안전수칙',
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
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '작업 전 안전점검회의(TBM) 활용 서식(예시)',
    sourceUrl:
      'https://edu.kosha.or.kr/headquater/support/pds/filedownload/20240618161529_4648504880514822912_pdf',
    disclaimer: DISCLAIMER,
    fields: routineFields,
    origin: 'builtin',
  },
  {
    id: 't1',
    builtinKey: 't1',
    category: 'TBM 주제',
    title: '중량물 취급과 협착 예방',
    summary:
      '유도자 배치와 신호를 통일하고, 손 끼임 위험구역에 접근하지 않으며, 작업 전 하중·지반 상태를 확인합니다.',
    reviewDate: REVIEWED,
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '위험성평가 절차 및 TBM 공유 안내',
    sourceUrl:
      'https://www.kosha.or.kr/ebook/fcatalog/access/ecatalogt.jsp?Dir=545&callmode=normal&catimage=&eclang=ko&start=22&um=s',
    disclaimer: DISCLAIMER,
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
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '안전한 보호구 착용 길잡이',
    sourceUrl:
      'https://miis.kosha.or.kr/oshci/info/viewDataInfo.do?bbsNo=2608&bbsType=B32',
    disclaimer: DISCLAIMER,
    fields: educationFields,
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
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '직업건강 가이드라인 — 근골격계질환 예방',
    sourceUrl:
      'https://kosha.or.kr/kosha/data/musculoskeletalPreventionData_A.do?articleNo=423772&attachNo=239316&mode=download',
    disclaimer: '통증·질환이 있으면 무리하지 말고 의료진의 안내를 우선하세요.',
    fields: stretchingFields,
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
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '사업장 비상상황 대비·응급조치 안내',
    sourceUrl:
      'https://www.kosha.or.kr/ebook/fcatalog/access/ecatalogt.jsp?Dir=560&callmode=normal&catimage=&eclang=ko&start=22&um=s',
    disclaimer: '응급상황에서는 119와 사업장 비상대응 절차를 우선 따르세요.',
    fields: emergencyFields,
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
    version: '1.0',
    sourceOrg: KOSHA,
    sourceTitle: '작업 전 안전점검회의(TBM) 활용 서식(예시)',
    sourceUrl:
      'https://edu.kosha.or.kr/headquater/support/pds/filedownload/20240618161529_4648504880514822912_pdf',
    disclaimer: DISCLAIMER,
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

export const DEFAULT_CONTENT: readonly ContentItem[] = deepFreeze(seed) as readonly ContentItem[];
/** Backwards-compatible alias used by older app code. */
export const CONTENT = DEFAULT_CONTENT;

/** Return an editable, detached copy of a content item. */
export function cloneContentItem(item: ContentItem): ContentItem {
  return {
    ...item,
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
