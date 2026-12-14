import { useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { TokenPayload } from '../types';
import { colors, radius, spacing } from '../theme';

export type KeyFormModalProps = {
  visible?: boolean;
  /** 会话里的用户分组，作为新密钥的默认分组。 */
  defaultGroup: string;
  onClose: () => void;
  /** 失败时抛出错误：弹窗保持打开并显示它。 */
  onSubmit: (payload: TokenPayload) => Promise<void>;
};

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 手输日期（YYYY-MM-DD），按本地零点解析；不引入额外的原生日期组件。 */
function parseExpirationDate(value: string): Date | null {
  const raw = value.trim();
  const match = DATE_PATTERN.exec(raw);
  if (!match) {
    return null;
  }
  const date = new Date(`${raw}T00:00:00`);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  // 2026-02-31 这类日期会被 JS 顺延到 3 月，按格式不合法处理。
  if (
    date.getFullYear() !== Number(match[1]) ||
    date.getMonth() !== Number(match[2]) - 1 ||
    date.getDate() !== Number(match[3])
  ) {
    return null;
  }
  return date;
}

/**
 * 创建密钥的公共字段。payload 的形状由 new-api 的 POST /api/token/ 决定，
 * 这里把“无限额度/永不限时”两个开关折算成服务端要的数值。
 */
export default function KeyFormModal({
  visible = true,
  defaultGroup,
  onClose,
  onSubmit,
}: KeyFormModalProps) {
  const [name, setName] = useState('');
  const [unlimited, setUnlimited] = useState(true);
  const [remainQuota, setRemainQuota] = useState('500000');
  const [neverExpires, setNeverExpires] = useState(true);
  const [expiration, setExpiration] = useState('');
  const [group, setGroup] = useState(defaultGroup || 'default');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit() {
    if (submitting) {
      return;
    }
    setError('');

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('请输入密钥名称');
      return;
    }

    let quota = 0;
    if (!unlimited) {
      const rawQuota = remainQuota.trim();
      quota = Number(rawQuota);
      if (!rawQuota || !Number.isFinite(quota) || quota < 0) {
        setError('请输入有效的剩余额度（不能为负）');
        return;
      }
    }

    let expiredTime = -1;
    if (!neverExpires) {
      const date = parseExpirationDate(expiration);
      const seconds = date ? Math.floor(date.getTime() / 1000) : NaN;
      if (!date || !Number.isFinite(seconds) || date.getTime() <= Date.now()) {
        setError('请输入将来的过期日期（YYYY-MM-DD）');
        return;
      }
      expiredTime = seconds;
    }

    const payload: TokenPayload = {
      name: trimmedName,
      expired_time: expiredTime,
      remain_quota: unlimited ? 0 : quota,
      unlimited_quota: unlimited,
      model_limits_enabled: false,
      group: group.trim() || 'default',
      cross_group_retry: false,
    };

    setSubmitting(true);
    try {
      await onSubmit(payload);
    } catch (cause) {
      // 失败不关闭弹窗：用户改一下就能重试，不用从头填。
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <View style={styles.sheet} testID="key-form">
          <View style={styles.head}>
            <Text style={styles.title}>创建密钥</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭创建密钥"
              onPress={onClose}
              style={styles.close}
            >
              <Text style={styles.closeText}>关闭</Text>
            </Pressable>
          </View>

          <ScrollView
            style={styles.body}
            contentContainerStyle={styles.bodyContent}
            keyboardShouldPersistTaps="handled"
          >
            <Text style={styles.label}>名称</Text>
            <TextInput
              testID="key-form-name"
              accessibilityLabel="密钥名称"
              style={styles.input}
              value={name}
              onChangeText={setName}
              placeholder="例如：生产环境"
              placeholderTextColor={colors.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
            />

            <View style={styles.switchRow}>
              <Text style={styles.switchLabel}>无限额度</Text>
              <Switch
                accessibilityLabel="无限额度"
                value={unlimited}
                onValueChange={setUnlimited}
                trackColor={{ false: colors.border, true: colors.primarySoft }}
                thumbColor={unlimited ? colors.primary : colors.surface}
              />
            </View>

            <Text style={styles.label}>剩余额度</Text>
            <TextInput
              testID="key-form-quota"
              accessibilityLabel="剩余额度"
              style={[styles.input, unlimited && styles.inputDisabled]}
              value={remainQuota}
              onChangeText={setRemainQuota}
              editable={!unlimited}
              keyboardType="number-pad"
              placeholder="0"
              placeholderTextColor={colors.textSecondary}
            />

            <View style={styles.switchRow}>
              <Text style={styles.switchLabel}>永不过期</Text>
              <Switch
                accessibilityLabel="永不过期"
                value={neverExpires}
                onValueChange={setNeverExpires}
                trackColor={{ false: colors.border, true: colors.primarySoft }}
                thumbColor={neverExpires ? colors.primary : colors.surface}
              />
            </View>

            {neverExpires ? null : (
              <>
                <Text style={styles.label}>过期日期</Text>
                <TextInput
                  testID="key-form-date"
                  accessibilityLabel="过期日期"
                  style={styles.input}
                  value={expiration}
                  onChangeText={setExpiration}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={colors.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="numbers-and-punctuation"
                />
              </>
            )}

            <Text style={styles.label}>分组</Text>
            <TextInput
              testID="key-form-group"
              accessibilityLabel="分组"
              style={styles.input}
              value={group}
              onChangeText={setGroup}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="default"
              placeholderTextColor={colors.textSecondary}
            />

            {error ? (
              <Text style={styles.error} testID="key-form-error">
                {error}
              </Text>
            ) : null}
          </ScrollView>

          <Pressable
            testID="key-form-submit"
            accessibilityRole="button"
            accessibilityLabel="创建密钥"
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
              <Text style={styles.submitText}>创建</Text>
            )}
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'flex-end',
  },
  sheet: {
    maxHeight: '88%',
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
  label: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
  },
  switchLabel: {
    fontSize: 14,
    fontWeight: '600',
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
  inputDisabled: {
    color: colors.textSecondary,
    backgroundColor: colors.background,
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
