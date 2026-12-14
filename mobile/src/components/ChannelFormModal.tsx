import { useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { CHANNEL_TYPE_OPTIONS, channelTypeLabel, parseChannelType } from '../channel-types';
import type { Channel } from '../types';
import { colors, radius, spacing } from '../theme';

/** 表单模式：新建时 key 必填，编辑时留空表示沿用服务端已有的 key。 */
export type ChannelFormMode = 'create' | 'edit';

/**
 * 表单产出的可写字段。刻意不包含 status / balance / used_quota /
 * response_time / test_time / created_time / channel_info：那些是服务端
 * 维护的只读字段，回传会让 new-api 用旧值覆盖刚算出来的状态。
 */
export type ChannelFormValues = {
  type: number;
  name: string;
  models: string;
  group: string;
  base_url: string | null;
  model_mapping: string | null;
  priority: number | null;
  weight: number | null;
  test_model: string | null;
  auto_ban: number | null;
  remark: string | null;
  setting: string | null;
  param_override: string | null;
  header_override: string | null;
  settings: string | null;
  /** 只在新建、或编辑时用户真的填了新 key 时出现。 */
  key?: string;
};

export type ChannelFormModalProps = {
  mode: ChannelFormMode;
  /** 编辑模式下的当前渠道，用来回填表单。 */
  channel?: Channel;
  /** 会话里的用户分组，作为新渠道的默认分组。 */
  defaultGroup: string;
  onClose: () => void;
  /** 失败时抛出错误：弹窗保持打开并就地显示它。 */
  onSubmit: (values: ChannelFormValues) => Promise<void>;
};

/** 整数校验：只认十进制整数，1e3 / 1.5 / 0x10 都不算。 */
const INTEGER_PATTERN = /^-?\d+$/;
const NAME_MAX_LENGTH = 64;
const GROUP_MAX_LENGTH = 64;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function readInteger(raw: string, label: string): Parsed<number | null> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (!INTEGER_PATTERN.test(trimmed)) {
    return { ok: false, error: `${label}必须是整数` };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return { ok: false, error: `${label}超出可表示范围` };
  }
  return { ok: true, value };
}

/**
 * JSON 字段只做“能不能解析”的检查，payload 里仍然放用户写的原始字符串：
 * 服务端自己会解析，重新序列化只会把注释、顺序和格式悄悄改掉。
 */
function readJson(raw: string, label: string): Parsed<string | null> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  try {
    JSON.parse(trimmed);
  } catch {
    return { ok: false, error: `${label}不是合法的 JSON` };
  }
  return { ok: true, value: raw };
}

function textValue(value: string | null | undefined): string {
  return value ?? '';
}

function numberValue(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

/**
 * new-api 用 GORM 的 `Updates(struct)` 落库，nil / 零值字段会被整个跳过。
 * 所以「清空」在编辑模式里要发 `""`：BaseURL / ModelMapping / TestModel /
 * Remark / Setting / ParamOverride / HeaderOverride 都是 `*string`，空串才是
 * 能真正落库的零值。发 null 会被跳过，界面清了、刷新又回来。
 */
function clearableText(
  value: string | null,
  mode: ChannelFormMode,
): string | null {
  if (mode !== 'edit') {
    return value;
  }
  return value ?? '';
}

/**
 * `settings` 是普通 string，`""` 同样被 `Updates` 跳过，怎么发都清不掉。
 * 所以编辑时留空就保持服务端原值，免得本地合并先把界面清成成功的样子。
 */
function keptText(
  value: string | null,
  fallback: string | null | undefined,
  mode: ChannelFormMode,
): string | null {
  if (mode === 'edit' && value === null) {
    return fallback ?? null;
  }
  return value;
}

/** 数字字段全是 `*int64` / `*uint` / `*int`：0 有意义，null 被跳过。 */
function keptNumber(
  value: number | null,
  fallback: number | null | undefined,
  mode: ChannelFormMode,
): number | null {
  if (value !== null) {
    return value;
  }
  if (mode !== 'edit') {
    return null;
  }
  return typeof fallback === 'number' && Number.isFinite(fallback)
    ? fallback
    : null;
}

/**
 * 渠道创建/编辑表单。
 *
 * payload 的形状由 new-api 的 POST /api/channel/（`{ mode: 'single', channel }`）
 * 和 PUT /api/channel/ 决定；外层封装在 api.ts 里，这里只产出 channel 本体。
 */
export default function ChannelFormModal({
  mode,
  channel,
  defaultGroup,
  onClose,
  onSubmit,
}: ChannelFormModalProps) {
  const [name, setName] = useState(textValue(channel?.name));
  const [typeText, setTypeText] = useState(
    String(channel?.type ?? CHANNEL_TYPE_OPTIONS[0].type),
  );
  const [key, setKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(textValue(channel?.base_url));
  const [models, setModels] = useState(textValue(channel?.models));
  const [group, setGroup] = useState(
    channel?.group || defaultGroup || 'default',
  );
  const [modelMapping, setModelMapping] = useState(
    textValue(channel?.model_mapping),
  );
  const [priority, setPriority] = useState(numberValue(channel?.priority));
  const [weight, setWeight] = useState(numberValue(channel?.weight));
  const [testModel, setTestModel] = useState(textValue(channel?.test_model));
  const [autoBan, setAutoBan] = useState(
    channel?.auto_ban === null || channel?.auto_ban === undefined
      ? mode === 'create'
        ? '1'
        : ''
      : String(channel.auto_ban),
  );
  const [remark, setRemark] = useState(textValue(channel?.remark));
  const [setting, setSetting] = useState(textValue(channel?.setting));
  const [paramOverride, setParamOverride] = useState(
    textValue(channel?.param_override),
  );
  const [headerOverride, setHeaderOverride] = useState(
    textValue(channel?.header_override),
  );
  const [settings, setSettings] = useState(textValue(channel?.settings));
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  /**
   * 同步闩：setState 要等下一次提交才生效，同一帧里的第二下按压看不到它。
   * 在 await 之前同步置位，保证双击只提交一次。
   */
  const submittingRef = useRef(false);

  function handleTypePress(type: number): void {
    setTypeText(String(type));
  }

  function validate(): ChannelFormValues | null {
    const type = parseChannelType(typeText);
    if (type === null) {
      setError('请输入有效的渠道类型（正整数）');
      return null;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('请输入渠道名称');
      return null;
    }
    const trimmedModels = models.trim();
    if (!trimmedModels) {
      setError('请输入模型列表');
      return null;
    }
    const trimmedKey = key.trim();
    if (mode === 'create' && !trimmedKey) {
      setError('请输入渠道密钥');
      return null;
    }

    const mapping = readJson(modelMapping, '模型映射');
    if (!mapping.ok) {
      setError(mapping.error);
      return null;
    }
    const parsedPriority = readInteger(priority, '优先级');
    if (!parsedPriority.ok) {
      setError(parsedPriority.error);
      return null;
    }
    const parsedWeight = readInteger(weight, '权重');
    if (!parsedWeight.ok) {
      setError(parsedWeight.error);
      return null;
    }
    // 服务端 weight 是 *uint：负数只会换回一句「参数错误」，这里先说清楚。
    if (parsedWeight.value !== null && parsedWeight.value < 0) {
      setError('权重不能为负数');
      return null;
    }
    const parsedAutoBan = readInteger(autoBan, '自动禁用');
    if (!parsedAutoBan.ok) {
      setError(parsedAutoBan.error);
      return null;
    }
    const jsonFields: Array<[string, string, string]> = [
      ['设置', setting, 'setting'],
      ['参数覆盖', paramOverride, 'param_override'],
      ['请求头覆盖', headerOverride, 'header_override'],
      ['高级设置', settings, 'settings'],
    ];
    const parsedJson: Record<string, string | null> = {};
    for (const [label, raw, field] of jsonFields) {
      const parsed = readJson(raw, label);
      if (!parsed.ok) {
        setError(parsed.error);
        return null;
      }
      parsedJson[field] = parsed.value;
    }

    const values: ChannelFormValues = {
      type,
      name: trimmedName,
      models: trimmedModels,
      group: group.trim() || 'default',
      base_url: clearableText(baseUrl.trim() || null, mode),
      model_mapping: clearableText(mapping.value, mode),
      priority: keptNumber(parsedPriority.value, channel?.priority, mode),
      weight: keptNumber(parsedWeight.value, channel?.weight, mode),
      test_model: clearableText(testModel.trim() || null, mode),
      auto_ban: keptNumber(parsedAutoBan.value, channel?.auto_ban, mode),
      remark: clearableText(remark.trim() || null, mode),
      setting: clearableText(parsedJson.setting, mode),
      param_override: clearableText(parsedJson.param_override, mode),
      header_override: clearableText(parsedJson.header_override, mode),
      settings: keptText(parsedJson.settings, channel?.settings, mode),
    };
    // 编辑时留空 = 保持原 key：属性整个不出现，避免把空串写回服务端。
    if (mode === 'create' || trimmedKey) {
      values.key = trimmedKey;
    }
    return values;
  }

  async function handleSubmit(): Promise<void> {
    if (submittingRef.current) {
      return;
    }
    submittingRef.current = true;
    setError('');
    try {
      const values = validate();
      if (!values) {
        return;
      }
      setSubmitting(true);
      try {
        await onSubmit(values);
      } catch (cause) {
        // 失败不关弹窗：改一下就能重试，不用从头填。
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setSubmitting(false);
      }
    } finally {
      submittingRef.current = false;
    }
  }

  const editing = mode === 'edit';
  const selectedType = parseChannelType(typeText);
  /**
   * 提交在飞时不许关窗：请求落地前卸载弹窗，失败原因就再也没地方显示，
   * 用户只看见渠道没建出来。同步闩和 state 一起看，同一帧也挡得住。
   */
  const closeBlocked = submitting || submittingRef.current;

  function requestClose(): void {
    if (submittingRef.current || submitting) {
      return;
    }
    onClose();
  }

  return (
    <Modal transparent animationType="slide" onRequestClose={requestClose}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.backdrop}>
          <View
            style={styles.sheet}
            testID="channel-form"
            accessibilityViewIsModal
          >
            <View style={styles.head}>
              <Text style={styles.title} accessibilityRole="header">
                {editing ? '编辑渠道' : '创建渠道'}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={editing ? '关闭编辑渠道' : '关闭创建渠道'}
                accessibilityState={{ disabled: closeBlocked }}
                disabled={closeBlocked}
                onPress={requestClose}
                style={[styles.close, closeBlocked && styles.closeDisabled]}
              >
                <Text style={styles.closeText}>关闭</Text>
              </Pressable>
            </View>

            <ScrollView
              style={styles.body}
              contentContainerStyle={styles.bodyContent}
              keyboardShouldPersistTaps="handled"
            >
              <Text style={styles.label}>渠道类型</Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.typeRow}
              >
                {CHANNEL_TYPE_OPTIONS.map(option => {
                  const selected = typeText.trim() === String(option.type);
                  return (
                    <Pressable
                      key={option.type}
                      testID={`channel-form-type-${option.type}`}
                      accessibilityRole="button"
                      accessibilityLabel={`类型 ${option.label}`}
                      accessibilityState={{ selected }}
                      onPress={() => handleTypePress(option.type)}
                      style={[styles.chip, selected && styles.chipSelected]}
                    >
                      <Text
                        style={[
                          styles.chipText,
                          selected && styles.chipTextSelected,
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              <TextInput
                testID="channel-form-type"
                accessibilityLabel="渠道类型编号"
                style={styles.input}
                value={typeText}
                onChangeText={setTypeText}
                keyboardType="number-pad"
                placeholder="自定义类型编号"
                placeholderTextColor={colors.textSecondary}
                maxLength={6}
              />
              <Text style={styles.hint} testID="channel-form-type-hint">
                {selectedType === null
                  ? '请输入正整数编号；服务端新增的类型会显示成「类型 N」'
                  : `当前：${channelTypeLabel(selectedType)}`}
              </Text>

              <Text style={styles.label}>名称</Text>
              <TextInput
                testID="channel-form-name"
                accessibilityLabel="渠道名称"
                style={styles.input}
                value={name}
                onChangeText={setName}
                placeholder="例如：生产 OpenAI"
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={NAME_MAX_LENGTH}
              />

              <Text style={styles.label}>密钥</Text>
              <TextInput
                testID="channel-form-key"
                accessibilityLabel="渠道密钥"
                style={styles.input}
                value={key}
                onChangeText={setKey}
                placeholder={editing ? '留空则保持原有密钥' : 'sk-...'}
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
              />
              {editing ? (
                <Text style={styles.hint} testID="channel-form-key-hint">
                  留空表示保持原有密钥；明文密钥服务端不会回传。
                </Text>
              ) : null}

              <Text style={styles.label}>接口地址</Text>
              <TextInput
                testID="channel-form-base-url"
                accessibilityLabel="接口地址"
                style={styles.input}
                value={baseUrl}
                onChangeText={setBaseUrl}
                placeholder="https://api.example.com"
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
              />

              <Text style={styles.label}>模型</Text>
              <TextInput
                testID="channel-form-models"
                accessibilityLabel="模型列表"
                style={styles.input}
                value={models}
                onChangeText={setModels}
                placeholder="gpt-4o,gpt-4o-mini"
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                multiline
              />

              <Text style={styles.label}>分组</Text>
              <TextInput
                testID="channel-form-group"
                accessibilityLabel="分组"
                style={styles.input}
                value={group}
                onChangeText={setGroup}
                placeholder="default"
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={GROUP_MAX_LENGTH}
              />

              <Text style={styles.label}>模型映射（JSON）</Text>
              <TextInput
                testID="channel-form-model-mapping"
                accessibilityLabel="模型映射"
                style={[styles.input, styles.multiline]}
                value={modelMapping}
                onChangeText={setModelMapping}
                placeholder='{"gpt-4o":"gpt-4o-mini"}'
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                multiline
              />

              <Text style={styles.label}>优先级</Text>
              <TextInput
                testID="channel-form-priority"
                accessibilityLabel="优先级"
                style={styles.input}
                value={priority}
                onChangeText={setPriority}
                placeholder="0"
                placeholderTextColor={colors.textSecondary}
                keyboardType="numbers-and-punctuation"
              />

              <Text style={styles.label}>权重</Text>
              <TextInput
                testID="channel-form-weight"
                accessibilityLabel="权重"
                style={styles.input}
                value={weight}
                onChangeText={setWeight}
                placeholder="0"
                placeholderTextColor={colors.textSecondary}
                keyboardType="numbers-and-punctuation"
              />

              <Text style={styles.label}>测试模型</Text>
              <TextInput
                testID="channel-form-test-model"
                accessibilityLabel="测试模型"
                style={styles.input}
                value={testModel}
                onChangeText={setTestModel}
                placeholder="留空则用渠道的第一个模型"
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
              />

              <Text style={styles.label}>自动禁用</Text>
              <TextInput
                testID="channel-form-auto-ban"
                accessibilityLabel="自动禁用"
                style={styles.input}
                value={autoBan}
                onChangeText={setAutoBan}
                placeholder="1 表示失败后自动停用"
                placeholderTextColor={colors.textSecondary}
                keyboardType="numbers-and-punctuation"
              />

              <Text style={styles.label}>备注</Text>
              <TextInput
                testID="channel-form-remark"
                accessibilityLabel="备注"
                style={styles.input}
                value={remark}
                onChangeText={setRemark}
                placeholder="可选"
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
              />

              <Text style={styles.sectionTitle}>高级（原始 JSON）</Text>

              <Text style={styles.label}>setting</Text>
              <TextInput
                testID="channel-form-setting"
                accessibilityLabel="setting"
                style={[styles.input, styles.multiline]}
                value={setting}
                onChangeText={setSetting}
                placeholder='{"timeout":30}'
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                multiline
              />

              <Text style={styles.label}>param_override</Text>
              <TextInput
                testID="channel-form-param-override"
                accessibilityLabel="param_override"
                style={[styles.input, styles.multiline]}
                value={paramOverride}
                onChangeText={setParamOverride}
                placeholder='{"temperature":0.5}'
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                multiline
              />

              <Text style={styles.label}>header_override</Text>
              <TextInput
                testID="channel-form-header-override"
                accessibilityLabel="header_override"
                style={[styles.input, styles.multiline]}
                value={headerOverride}
                onChangeText={setHeaderOverride}
                placeholder='{"X-Custom":"1"}'
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                multiline
              />

              <Text style={styles.label}>settings</Text>
              <TextInput
                testID="channel-form-settings"
                accessibilityLabel="settings"
                style={[styles.input, styles.multiline]}
                value={settings}
                onChangeText={setSettings}
                placeholder='{"force_format":true}'
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                multiline
              />

              {error ? (
                <Text
                  style={styles.error}
                  testID="channel-form-error"
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                >
                  {error}
                </Text>
              ) : null}
            </ScrollView>

            <Pressable
              testID="channel-form-submit"
              accessibilityRole="button"
              accessibilityLabel={editing ? '保存渠道' : '创建渠道'}
              accessibilityState={{ disabled: submitting }}
              disabled={submitting}
              onPress={() => void handleSubmit()}
              style={({ pressed }) => [
                styles.submit,
                pressed && styles.submitPressed,
                submitting && styles.submitDisabled,
              ]}
            >
              {submitting ? (
                <ActivityIndicator color="#ffffff" size="small" />
              ) : (
                <Text style={styles.submitText}>
                  {editing ? '保存' : '创建'}
                </Text>
              )}
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'flex-end',
  },
  sheet: {
    maxHeight: '92%',
    backgroundColor: colors.background,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.xl,
    gap: spacing.md,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.text,
  },
  close: {
    minHeight: 44,
    minWidth: 44,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  closeDisabled: {
    opacity: 0.4,
  },
  closeText: {
    fontSize: 14,
    color: colors.textSecondary,
  },
  body: {
    flexGrow: 0,
  },
  bodyContent: {
    gap: spacing.sm,
    paddingBottom: spacing.sm,
  },
  typeRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingVertical: 2,
  },
  chip: {
    minHeight: 36,
    paddingHorizontal: spacing.md,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  chipSelected: {
    borderColor: colors.primary,
    backgroundColor: colors.primarySoft,
  },
  chipText: {
    fontSize: 13,
    color: colors.textSecondary,
  },
  chipTextSelected: {
    color: colors.primary,
    fontWeight: '600',
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  sectionTitle: {
    marginTop: spacing.sm,
    fontSize: 14,
    fontWeight: '700',
    color: colors.text,
  },
  input: {
    minHeight: 44,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    fontSize: 15,
    color: colors.text,
  },
  multiline: {
    minHeight: 72,
    textAlignVertical: 'top',
    fontFamily: 'Menlo',
    fontSize: 13,
  },
  hint: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.textSecondary,
  },
  error: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.danger,
  },
  submit: {
    minHeight: 48,
    borderRadius: radius.md,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  submitPressed: {
    opacity: 0.85,
  },
  submitDisabled: {
    opacity: 0.6,
  },
  submitText: {
    fontSize: 16,
    fontWeight: '700',
    color: '#ffffff',
  },
});
