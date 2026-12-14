import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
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
import {
  LoginVerificationRequiredError,
  NewApiClient,
  RateLimitError,
  accountIdOf,
  hostOf,
} from '../api';
import type { StoredSession } from '../api';
import {
  addAddress,
  clearAddresses,
  listAddresses,
  removeAddress,
} from '../address-history';
import type { LoginChallenge } from '../types';
import { colors, radius, spacing } from '../theme';

/** 登录与验证码走的是 new-api 的关键路由限额（默认 20 次 / 20 分钟）。 */
function describeLoginError(error: unknown): string {
  if (error instanceof RateLimitError) {
    const seconds = error.retryAfterMs
      ? Math.ceil(error.retryAfterMs / 1000)
      : null;
    return seconds
      ? `站点登录接口已限流（429），请等待约 ${seconds} 秒后再试`
      : '站点登录接口已限流（429），请稍后再试';
  }
  return error instanceof Error ? error.message : String(error);
}

export type LoginFormProps = {
  onLoggedIn: () => void;
  /** Why the previous session ended, so the login screen can explain itself. */
  notice?: string;
  /** 本机已保存的账号，可一键切换回看板。 */
  accounts?: StoredSession[];
  activeAccountId?: string | null;
  onSwitchAccount?: (accountId: string) => void;
  /** 从看板进入“添加账号”时显示返回入口。 */
  onCancel?: () => void;
  /** 安全存储迁移或明文清理失败时保留的提示文案。 */
  secureStorageWarning?: string | null;
};

type PendingVerification = {
  client: NewApiClient;
  challenge: LoginChallenge;
  baseUrl: string;
  username: string;
};

export default function LoginForm({
  onLoggedIn,
  notice,
  accounts = [],
  activeAccountId = null,
  onSwitchAccount,
  onCancel,
  secureStorageWarning = null,
}: LoginFormProps) {
  const [baseUrl, setBaseUrl] = useState('https://');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [verification, setVerification] = useState<PendingVerification | null>(
    null,
  );
  const [verificationCode, setVerificationCode] = useState('');
  const [addressHistory, setAddressHistory] = useState<string[]>([]);
  const [historyVisible, setHistoryVisible] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [pendingHistoryMutations, setPendingHistoryMutations] = useState(0);
  const historyMutationPending = pendingHistoryMutations > 0;

  useEffect(() => {
    let active = true;
    listAddresses()
      .then(addresses => {
        if (active) setAddressHistory(addresses);
      })
      .catch(() => {
        if (active) setAddressHistory([]);
      });
    return () => {
      active = false;
    };
  }, []);

  async function recordSuccessfulAddress(address: string): Promise<void> {
    try {
      await addAddress(address);
    } catch {
      // Address history is optional; never turn a successful login into a failure.
    }
  }

  async function handleRemoveAddress(address: string): Promise<void> {
    setPendingHistoryMutations(count => count + 1);
    setHistoryError('');
    try {
      await removeAddress(address);
      setAddressHistory(current => current.filter(item => item !== address));
    } catch {
      setHistoryError('无法删除地址，请稍后重试');
    } finally {
      setPendingHistoryMutations(count => count - 1);
    }
  }

  async function handleClearAddresses(): Promise<void> {
    setPendingHistoryMutations(count => count + 1);
    setHistoryError('');
    try {
      await clearAddresses();
      setAddressHistory([]);
    } catch {
      setHistoryError('无法清空地址历史，请稍后重试');
    } finally {
      setPendingHistoryMutations(count => count - 1);
    }
  }

  async function handleLogin() {
    if (loading) {
      return;
    }
    const trimmedBaseUrl = baseUrl.trim();
    if (!trimmedBaseUrl || !username.trim() || !password) {
      setError('请填写完整的中转站地址、账号和密码');
      return;
    }
    if (!/^https?:\/\//i.test(trimmedBaseUrl)) {
      setError('中转站地址需以 http:// 或 https:// 开头');
      return;
    }

    setLoading(true);
    setError('');
    try {
      const client = new NewApiClient(trimmedBaseUrl);
      try {
        await client.passwordLogin(username.trim(), password);
      } catch (loginError) {
        if (loginError instanceof LoginVerificationRequiredError) {
          setVerification({
            client,
            challenge: loginError.challenge,
            baseUrl: trimmedBaseUrl,
            username: username.trim(),
          });
          setVerificationCode('');
          setError('');
          return;
        }
        throw loginError;
      }
      await recordSuccessfulAddress(trimmedBaseUrl);
      onLoggedIn();
    } catch (loginError) {
      setError(describeLoginError(loginError));
    } finally {
      setLoading(false);
    }
  }

  async function handleVerify() {
    if (loading || !verification) {
      return;
    }
    setLoading(true);
    setError('');
    try {
      await verification.client.verifyLogin(
        verification.challenge.flow_token,
        verificationCode,
      );
      await recordSuccessfulAddress(verification.baseUrl);
      onLoggedIn();
    } catch (loginError) {
      setError(describeLoginError(loginError));
    } finally {
      setLoading(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.container}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <View style={styles.brand}>
          <Image
            source={require('../assets/login-logo.png')}
            style={styles.logo}
            resizeMode="contain"
            accessibilityLabel="NewApiApp"
          />
          <Text style={styles.title}>NewApiApp</Text>
          <Text style={styles.subtitle}>new-api 中转站移动客户端</Text>
        </View>

        {onCancel ? (
          <Pressable
            style={styles.backButton}
            onPress={onCancel}
            disabled={loading}
          >
            <Text style={styles.backButtonText}>← 返回看板</Text>
          </Pressable>
        ) : null}

        {accounts.length > 0 ? (
          <View style={styles.savedSection}>
            <Text style={styles.savedTitle}>已保存的账号</Text>
            {accounts.map(account => {
              const id = accountIdOf(account);
              const isActive = id === activeAccountId;
              return (
                <View key={id} style={styles.savedRow}>
                  <View style={styles.savedMain}>
                    <View style={styles.savedNameRow}>
                      <Text style={styles.savedName} numberOfLines={1}>
                        {account.user?.display_name ||
                          account.user?.username ||
                          '未命名账号'}
                      </Text>
                      {isActive ? (
                        <Text style={styles.savedCurrent}>当前</Text>
                      ) : null}
                    </View>
                    <Text style={styles.savedHost} numberOfLines={1}>
                      {hostOf(account.baseUrl)} ·{' '}
                      {account.user?.username || '未知用户'}
                    </Text>
                  </View>
                  {isActive ? null : (
                    <Pressable
                      style={styles.savedSwitch}
                      onPress={() => onSwitchAccount?.(id)}
                      disabled={loading}
                    >
                      <Text style={styles.savedSwitchText}>切换</Text>
                    </Pressable>
                  )}
                </View>
              );
            })}
          </View>
        ) : null}

        <View style={styles.card}>
          {error ? (
            <View style={styles.alert}>
              <Text style={styles.alertText}>{error}</Text>
            </View>
          ) : null}
          {notice ? (
            <View style={styles.alert}>
              <Text style={styles.alertText}>{notice}</Text>
            </View>
          ) : null}
          {secureStorageWarning ? (
            <View style={styles.degraded}>
              <Text style={styles.degradedTitle}>安全存储提示</Text>
              <Text style={styles.degradedText}>{secureStorageWarning}</Text>
            </View>
          ) : null}

          {verification ? (
            <>
              <Text style={styles.summaryText}>
                {verification.baseUrl} · {verification.username}
              </Text>
              <Text style={styles.label}>动态验证码</Text>
              <TextInput
                style={styles.input}
                value={verificationCode}
                onChangeText={setVerificationCode}
                placeholder="请输入 2FA 动态验证码"
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="number-pad"
                returnKeyType="go"
                autoFocus
                onSubmitEditing={() => void handleVerify()}
              />
              <Pressable
                style={({ pressed }) => [
                  styles.button,
                  pressed ? styles.buttonPressed : null,
                  loading ? styles.buttonDisabled : null,
                ]}
                onPress={() => void handleVerify()}
                disabled={loading}
              >
                {loading ? (
                  <ActivityIndicator color="#ffffff" size="small" />
                ) : null}
                <Text style={styles.buttonText}>
                  {loading ? '验证中…' : '验证并登录'}
                </Text>
              </Pressable>
              <Pressable
                style={styles.linkButton}
                onPress={() => {
                  setVerification(null);
                  setVerificationCode('');
                }}
                disabled={loading}
              >
                <Text style={styles.linkText}>返回上一步</Text>
              </Pressable>
            </>
          ) : (
            <>
              <Text style={styles.label}>中转站根地址</Text>
              <View style={styles.addressRow}>
                <TextInput
                  style={[styles.input, styles.addressInput]}
                  value={baseUrl}
                  onChangeText={setBaseUrl}
                  placeholder="https://api.example.com"
                  placeholderTextColor={colors.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  returnKeyType="next"
                  accessibilityLabel="中转站根地址"
                />
                <Pressable
                  style={({ pressed }) => [
                    styles.historyButton,
                    pressed ? styles.historyButtonPressed : null,
                    loading ? styles.buttonDisabled : null,
                  ]}
                  onPress={() => {
                    setHistoryError('');
                    setHistoryVisible(true);
                  }}
                  disabled={loading}
                  accessibilityRole="button"
                  accessibilityLabel="查看登录地址历史"
                >
                  <Text style={styles.historyButtonText}>历史</Text>
                </Pressable>
              </View>

              <Text style={styles.label}>账号</Text>
              <TextInput
                style={styles.input}
                value={username}
                onChangeText={setUsername}
                placeholder="用户名"
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="next"
              />

              <Text style={styles.label}>密码</Text>
              <TextInput
                style={styles.input}
                value={password}
                onChangeText={setPassword}
                placeholder="密码"
                placeholderTextColor={colors.textSecondary}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="go"
                onSubmitEditing={() => void handleLogin()}
              />

              <Pressable
                style={({ pressed }) => [
                  styles.button,
                  pressed ? styles.buttonPressed : null,
                  loading ? styles.buttonDisabled : null,
                ]}
                onPress={() => void handleLogin()}
                disabled={loading}
              >
                {loading ? (
                  <ActivityIndicator color="#ffffff" size="small" />
                ) : null}
                <Text style={styles.buttonText}>
                  {loading ? '登录中…' : '登录'}
                </Text>
              </Pressable>
            </>
          )}
        </View>

        <Text style={styles.footer}>
          登录信息仅保存在本机，不会上传到第三方。
        </Text>
      </ScrollView>

      <Modal
        visible={historyVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setHistoryVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View
            style={styles.historyModal}
            testID="login-address-history-modal"
            accessibilityViewIsModal
          >
            <View style={styles.historyHeader}>
              <Text style={styles.historyTitle} accessibilityRole="header">
                登录地址历史
              </Text>
              <Pressable
                style={styles.historyClose}
                onPress={() => setHistoryVisible(false)}
                accessibilityRole="button"
                accessibilityLabel="关闭登录地址历史"
              >
                <Text style={styles.historyCloseText}>关闭</Text>
              </Pressable>
            </View>

            {historyError ? (
              <Text
                style={styles.historyError}
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
              >
                {historyError}
              </Text>
            ) : null}

            {addressHistory.length > 0 ? (
              <ScrollView
                style={styles.historyList}
                contentContainerStyle={styles.historyListContent}
              >
                {addressHistory.map(address => (
                  <View key={address} style={styles.historyRow}>
                    <Pressable
                      style={({ pressed }) => [
                        styles.historySelect,
                        pressed ? styles.historySelectPressed : null,
                      ]}
                      onPress={() => {
                        setBaseUrl(address);
                        setHistoryVisible(false);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`选择地址 ${address}`}
                    >
                      <Text style={styles.historyAddress} numberOfLines={2}>
                        {address}
                      </Text>
                    </Pressable>
                    <Pressable
                      style={({ pressed }) => [
                        styles.historyDelete,
                        pressed ? styles.historyDeletePressed : null,
                        historyMutationPending ? styles.buttonDisabled : null,
                      ]}
                      onPress={() => handleRemoveAddress(address)}
                      disabled={historyMutationPending}
                      accessibilityRole="button"
                      accessibilityLabel={`删除地址 ${address}`}
                    >
                      <Text style={styles.historyDeleteText}>删除</Text>
                    </Pressable>
                  </View>
                ))}
              </ScrollView>
            ) : (
              <Text style={styles.historyEmpty}>暂无已保存的登录地址</Text>
            )}

            {addressHistory.length > 0 ? (
              <Pressable
                style={({ pressed }) => [
                  styles.historyClear,
                  pressed ? styles.historyClearPressed : null,
                  historyMutationPending ? styles.buttonDisabled : null,
                ]}
                onPress={() => handleClearAddresses()}
                disabled={historyMutationPending}
                accessibilityRole="button"
                accessibilityLabel="清空登录地址历史"
              >
                <Text style={styles.historyClearText}>清空历史</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  container: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: spacing.xl,
    gap: spacing.xl,
  },
  brand: {
    alignItems: 'center',
    gap: spacing.xs,
  },
  backButton: {
    alignSelf: 'flex-start',
    paddingVertical: spacing.xs,
  },
  backButtonText: {
    fontSize: 14,
    color: colors.primary,
    fontWeight: '500',
  },
  savedSection: {
    gap: spacing.sm,
  },
  savedTitle: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  savedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.md,
  },
  savedMain: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  savedNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  savedName: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: '600',
    color: colors.text,
  },
  savedCurrent: {
    fontSize: 11,
    color: colors.primary,
    backgroundColor: colors.primarySoft,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.sm,
    overflow: 'hidden',
  },
  savedHost: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  savedSwitch: {
    backgroundColor: colors.primary,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  savedSwitchText: {
    fontSize: 13,
    color: '#ffffff',
    fontWeight: '600',
  },
  logo: {
    width: 64,
    height: 64,
    marginBottom: spacing.sm,
  },
  title: {
    fontSize: 24,
    fontWeight: '700',
    color: colors.text,
  },
  subtitle: {
    fontSize: 13,
    color: colors.textSecondary,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.lg,
    gap: spacing.xs,
  },
  alert: {
    backgroundColor: colors.dangerSoft,
    borderRadius: radius.sm,
    padding: spacing.md,
    marginBottom: spacing.sm,
  },
  alertText: {
    color: colors.danger,
    fontSize: 13,
    lineHeight: 18,
  },
  degraded: {
    backgroundColor: colors.warningSoft,
    borderRadius: radius.sm,
    padding: spacing.md,
    marginBottom: spacing.sm,
    gap: 2,
  },
  degradedTitle: {
    color: colors.warning,
    fontSize: 13,
    fontWeight: '600',
  },
  degradedText: {
    color: colors.warning,
    fontSize: 12,
    lineHeight: 18,
  },
  summaryText: {
    fontSize: 13,
    color: colors.textSecondary,
    marginBottom: spacing.sm,
  },
  label: {
    fontSize: 13,
    fontWeight: '500',
    color: colors.text,
    marginBottom: spacing.xs,
    marginTop: spacing.sm,
  },
  input: {
    height: 44,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.background,
    paddingHorizontal: spacing.md,
    fontSize: 15,
    color: colors.text,
  },
  addressRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  addressInput: {
    flex: 1,
    minWidth: 0,
  },
  historyButton: {
    minWidth: 64,
    height: 44,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  historyButtonPressed: {
    opacity: 0.7,
  },
  historyButtonText: {
    color: colors.primary,
    fontSize: 14,
    fontWeight: '600',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(22, 35, 60, 0.45)',
    justifyContent: 'center',
    padding: spacing.xl,
  },
  historyModal: {
    width: '100%',
    maxWidth: 480,
    maxHeight: '80%',
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.lg,
    gap: spacing.md,
  },
  historyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  historyTitle: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 18,
    fontWeight: '700',
  },
  historyClose: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  historyCloseText: {
    color: colors.primary,
    fontSize: 14,
    fontWeight: '500',
  },
  historyError: {
    color: colors.danger,
    fontSize: 13,
    lineHeight: 18,
  },
  historyList: {
    flexShrink: 1,
  },
  historyListContent: {
    gap: spacing.sm,
    paddingBottom: spacing.sm,
  },
  historyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    paddingVertical: spacing.xs,
  },
  historySelect: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    justifyContent: 'center',
  },
  historySelectPressed: {
    opacity: 0.65,
  },
  historyAddress: {
    color: colors.text,
    fontSize: 14,
    lineHeight: 20,
  },
  historyDelete: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
  },
  historyDeletePressed: {
    opacity: 0.65,
  },
  historyDeleteText: {
    color: colors.danger,
    fontSize: 13,
    fontWeight: '600',
  },
  historyEmpty: {
    color: colors.textSecondary,
    fontSize: 14,
    paddingVertical: spacing.xl,
    textAlign: 'center',
  },
  historyClear: {
    minHeight: 44,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: spacing.sm,
  },
  historyClearPressed: {
    opacity: 0.65,
  },
  historyClearText: {
    color: colors.danger,
    fontSize: 14,
    fontWeight: '600',
  },
  button: {
    marginTop: spacing.xl,
    height: 46,
    borderRadius: radius.sm,
    backgroundColor: colors.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  buttonPressed: {
    opacity: 0.85,
  },
  buttonDisabled: {
    opacity: 0.7,
  },
  buttonText: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '600',
  },
  linkButton: {
    marginTop: spacing.sm,
    alignItems: 'center',
    paddingVertical: spacing.xs,
  },
  linkText: {
    color: colors.primary,
    fontSize: 14,
    fontWeight: '500',
  },
  footer: {
    textAlign: 'center',
    fontSize: 12,
    color: colors.textSecondary,
  },
});
