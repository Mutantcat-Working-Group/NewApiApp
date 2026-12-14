import { useMemo, useState } from 'react';
import {
  Alert,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { accountIdOf, formatQuota, hostOf } from '../api';
import type { StoredSession } from '../api';
import { formatCacheAge } from '../cache';
import { formatNumber } from '../format';
import type { RateLimitStatus } from '../rate-limit';
import type { LogStat, NewApiStatus, QuotaDateItem, SelfUser, TokenItem } from '../types';
import { deriveUsage } from '../usage';
import StatCard from './StatCard';
import UsageBreakdown from './UsageBreakdown';
import { colors, radius, spacing } from '../theme';

export type DashboardScreenProps = {
  session: StoredSession;
  status: NewApiStatus | null;
  user: SelfUser | null;
  logStat: LogStat | null;
  /** 近 24 小时的按小时用量原始行；null 表示站点没返回这一项。 */
  quotaDates: QuotaDateItem[] | null;
  tokens: TokenItem[];
  /** 服务端报的令牌总数；列表只显示第 1 页，两者可能不相等。 */
  tokensTotal: number;
  accounts: StoredSession[];
  activeAccountId: string | null;
  loading: boolean;
  error: string;
  secureStorageWarning: string | null;
  /** 界面当前显示的数据取自缓存时的时间戳；null 表示本轮是实时数据。 */
  dataSavedAt: number | null;
  rateLimit: RateLimitStatus | null;
  onRefresh: () => void;
  onLogout: () => void;
  onSwitchAccount: (accountId: string) => void;
  onRemoveAccount: (accountId: string) => void;
  onAddAccount: () => void;
};

/** 限流降级提示文案。站点频率上限到了就明说，不静默用旧数据糊弄。 */
function degradeText(dataSavedAt: number | null, rateLimit: RateLimitStatus | null): string {
  const parts: string[] = [];
  if (dataSavedAt !== null) {
    parts.push(`显示的是 ${formatCacheAge(dataSavedAt)}缓存的数据`);
  } else {
    parts.push('已暂停本轮刷新，显示上一次的数据');
  }
  if (rateLimit?.limited) {
    const seconds = rateLimit.retryInMs ? Math.ceil(rateLimit.retryInMs / 1000) : null;
    parts.push(
      seconds
        ? `站点频率已到上限（${rateLimit.cls === 'critical' ? '登录/令牌' : '接口'}档），${seconds} 秒后重试`
        : '站点频率已到上限，稍后重试',
    );
  }
  return parts.join('；');
}

/** 降级模式下缓存里没有 key：显示 “-”，不要显示空白让人以为字段丢了。 */
function maskKey(key: string | undefined): string {
  if (!key) {
    return '-';
  }
  if (key.length <= 12) {
    return key;
  }
  return `${key.slice(0, 8)}...${key.slice(-4)}`;
}

function formatTimestamp(timestamp: number): string {
  if (!timestamp) {
    return '永久';
  }
  const date = new Date(timestamp * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export default function DashboardScreen({
  session,
  status,
  user,
  logStat,
  quotaDates,
  tokens,
  tokensTotal,
  accounts,
  activeAccountId,
  loading,
  error,
  secureStorageWarning,
  dataSavedAt,
  rateLimit,
  onRefresh,
  onLogout,
  onSwitchAccount,
  onRemoveAccount,
  onAddAccount,
}: DashboardScreenProps) {
  const insets = useSafeAreaInsets();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const remaining = formatQuota(user?.quota ?? 0, status);
  const used = formatQuota(user?.used_quota ?? 0, status);
  const consumed = formatQuota(logStat?.quota ?? 0, status);
  const degraded = Boolean(rateLimit?.limited || dataSavedAt !== null);
  // 缓存里的原始行可能是一小时前的；派生时按当前时间重算窗口，
  // 时间戳随之推进，和卡片上“近一小时”的说法对得上。
  const derived = useMemo(() => deriveUsage(quotaDates ?? []), [quotaDates]);
  const hasUsage = quotaDates !== null;
  // 看板只拉第 1 页（服务端每页最多 100 条），总数用服务端报的 total。
  // 两者不一致时只提示“没显示全”，不为剩余部分再发请求（设计 §11）。
  const totalTokens = Math.max(tokensTotal, tokens.length);
  const hiddenTokens = totalTokens - tokens.length;

  function confirmRemove(accountId: string) {
    Alert.alert(
      '移除账号',
      '将清除本机保存的登录状态。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '移除',
          style: 'destructive',
          onPress: () => onRemoveAccount(accountId),
        },
      ],
    );
  }

  // 底部安全区由 MobileTabShell/MobileTabBar 负责，这里只留视觉留白，
  // 否则滚到底的内容会被再顶起一个 home indicator 的高度。
  const contentPadding = {
    paddingTop: insets.top + spacing.lg,
    paddingBottom: spacing.xl,
  };

  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={[styles.content, contentPadding]}
      refreshControl={
        <RefreshControl refreshing={loading} onRefresh={onRefresh} tintColor={colors.primary} />
      }
    >
      <View style={styles.header}>
        <View style={styles.headerText}>
          <Text style={styles.appName}>NewApiApp</Text>
          <Text style={styles.siteName} numberOfLines={1}>
            {status?.system_name || 'new-api'} · {status?.version || '-'}
          </Text>
        </View>
        <View style={styles.headerActions}>
          <Text style={styles.switchText} onPress={() => setSwitcherOpen(true)}>
            切换
          </Text>
          <Text style={styles.logout} onPress={onLogout}>
            退出
          </Text>
        </View>
      </View>

      <Text style={styles.siteUrl} numberOfLines={1}>
        {session.baseUrl}
      </Text>
      {/* 发行方信息：由异猫工作群（mutantcat.org）发行。 */}
      <Text style={styles.siteUrl} numberOfLines={1}>
        发行方：异猫工作群（mutantcat.org） · github.com/Mutantcat-Working-Group
      </Text>

      {error ? (
        <View style={styles.alert}>
          <Text style={styles.alertText}>{error}</Text>
        </View>
      ) : null}
      {secureStorageWarning ? (
        <View style={styles.degraded}>
          <Text style={styles.degradedTitle}>安全存储提示</Text>
          <Text style={styles.degradedText}>{secureStorageWarning}</Text>
        </View>
      ) : null}
      {degraded ? (
        <View style={styles.degraded}>
          <Text style={styles.degradedTitle}>已降级显示缓存数据</Text>
          <Text style={styles.degradedText}>{degradeText(dataSavedAt, rateLimit)}</Text>
        </View>
      ) : null}

      <View style={styles.balanceCard}>
        <Text style={styles.balanceLabel}>剩余额度</Text>
        <Text style={styles.balanceValue} numberOfLines={1} adjustsFontSizeToFit>
          {remaining}
        </Text>
        <Text style={styles.balanceHint} numberOfLines={1}>
          {user?.display_name || user?.username || '未登录'} · {user?.group || '默认分组'}
        </Text>
      </View>

      <View style={styles.grid}>
        <StatCard label="已用额度" value={used} />
        <StatCard label="累计请求次数" value={String(user?.request_count ?? 0)} />
      </View>
      <View style={styles.grid}>
        <StatCard label="近 24 小时消耗" value={consumed} />
        <StatCard label="令牌数量" value={String(totalTokens)} />
      </View>
      <View style={styles.grid}>
        <StatCard
          label="近 24 小时 Token"
          value={hasUsage ? formatNumber(derived.total.tokenUsed) : '-'}
          hint={hasUsage ? '输入 + 输出' : '站点未开放用量接口'}
        />
        <StatCard
          label="近 24 小时请求"
          value={hasUsage ? formatNumber(derived.total.count) : '-'}
          hint={hasUsage ? '次' : '站点未开放用量接口'}
        />
      </View>
      <View style={styles.grid}>
        <StatCard
          label="近 1 小时 Token"
          value={hasUsage ? formatNumber(derived.hour.tokenUsed) : '-'}
          hint={hasUsage ? '输入 + 输出' : '站点未开放用量接口'}
        />
        <StatCard
          label="近 1 小时请求"
          value={hasUsage ? formatNumber(derived.hour.count) : '-'}
          hint={hasUsage ? '次' : '站点未开放用量接口'}
        />
      </View>
      <View style={styles.grid}>
        <StatCard label="RPM" value={String(logStat?.rpm ?? 0)} hint="近 24 小时" />
        <StatCard label="TPM" value={String(logStat?.tpm ?? 0)} hint="近 24 小时" />
      </View>

      <UsageBreakdown
        models={derived.models}
        hours={derived.hours}
        empty={!hasUsage || derived.total.tokenUsed + derived.total.count === 0}
      />

      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>API 令牌</Text>
        <Text style={styles.sectionCount}>{totalTokens}</Text>
      </View>
      {hiddenTokens > 0 ? (
        <Text style={styles.tokenHint}>
          仅显示前 {tokens.length} 个令牌，共 {totalTokens} 个
        </Text>
      ) : null}

      {tokens.length === 0 ? (
        <View style={styles.empty}>
          <Text style={styles.emptyText}>暂无令牌</Text>
        </View>
      ) : (
        <View style={styles.tokenList}>
          {tokens.map((token) => (
            <View key={token.id} style={styles.tokenRow}>
              <View style={styles.tokenMain}>
                <View style={styles.tokenTitleRow}>
                  <Text style={styles.tokenName} numberOfLines={1}>
                    {token.name || `令牌 #${token.id}`}
                  </Text>
                  <View
                    style={[
                      styles.badge,
                      token.status === 1 ? styles.badgeOn : styles.badgeOff,
                    ]}
                  >
                    <Text
                      style={[
                        styles.badgeText,
                        token.status === 1 ? styles.badgeTextOn : styles.badgeTextOff,
                      ]}
                    >
                      {token.status === 1 ? '启用' : '禁用'}
                    </Text>
                  </View>
                </View>
                <Text style={styles.tokenKey} numberOfLines={1}>
                  {maskKey(token.key)}
                </Text>
                <Text style={styles.tokenMeta} numberOfLines={1}>
                  剩余 {token.unlimited_quota ? '无限' : formatQuota(token.remain_quota, status)} ·{' '}
                  {formatTimestamp(token.expired_time)}过期
                </Text>
              </View>
            </View>
          ))}
        </View>
      )}

      <Modal
        visible={switcherOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setSwitcherOpen(false)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setSwitcherOpen(false)}>
          <Pressable style={[styles.modalCard, { marginBottom: insets.bottom + spacing.md }]}>
            <View style={styles.modalHead}>
              <Text style={styles.modalTitle}>切换账号</Text>
              <Pressable onPress={() => setSwitcherOpen(false)}>
                <Text style={styles.modalClose}>关闭</Text>
              </Pressable>
            </View>
            <View style={styles.accountList}>
              {accounts.map((account) => {
                const id = accountIdOf(account);
                const isActive = id === activeAccountId;
                return (
                  <View key={id} style={styles.accountRow}>
                    <View style={styles.accountMain}>
                      <View style={styles.accountNameRow}>
                        <Text style={styles.accountName} numberOfLines={1}>
                          {account.user?.display_name || account.user?.username || '未命名账号'}
                        </Text>
                        {isActive ? <Text style={styles.currentBadge}>当前</Text> : null}
                      </View>
                      <Text style={styles.accountHost} numberOfLines={1}>
                        {hostOf(account.baseUrl)} · {account.user?.username || '未知用户'}
                      </Text>
                    </View>
                    {isActive ? null : (
                      <Pressable
                        style={styles.switchButton}
                        onPress={() => {
                          setSwitcherOpen(false);
                          onSwitchAccount(id);
                        }}
                      >
                        <Text style={styles.switchButtonText}>切换</Text>
                      </Pressable>
                    )}
                    <Pressable style={styles.removeButton} onPress={() => confirmRemove(id)}>
                      <Text style={styles.removeButtonText}>移除</Text>
                    </Pressable>
                  </View>
                );
              })}
            </View>
            <Pressable
              style={styles.addAccountButton}
              onPress={() => {
                setSwitcherOpen(false);
                onAddAccount();
              }}
            >
              <Text style={styles.addAccountText}>+ 添加账号</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    paddingHorizontal: spacing.lg,
    gap: spacing.md,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  headerText: {
    flexShrink: 1,
  },
  appName: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.text,
  },
  siteName: {
    fontSize: 12,
    color: colors.textSecondary,
    marginTop: 2,
  },
  logout: {
    fontSize: 14,
    color: colors.danger,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  switchText: {
    fontSize: 14,
    color: colors.primary,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  siteUrl: {
    fontSize: 12,
    color: colors.textSecondary,
    marginTop: -spacing.sm,
  },
  alert: {
    backgroundColor: colors.dangerSoft,
    borderRadius: radius.sm,
    padding: spacing.md,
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
    lineHeight: 17,
  },
  balanceCard: {
    backgroundColor: colors.primary,
    borderRadius: radius.lg,
    padding: spacing.lg,
    gap: spacing.xs,
  },
  balanceLabel: {
    fontSize: 12,
    color: 'rgba(255, 255, 255, 0.8)',
  },
  balanceValue: {
    fontSize: 34,
    fontWeight: '700',
    color: '#ffffff',
  },
  balanceHint: {
    fontSize: 12,
    color: 'rgba(255, 255, 255, 0.8)',
  },
  grid: {
    flexDirection: 'row',
    gap: spacing.md,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.sm,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.text,
  },
  sectionCount: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  tokenHint: {
    fontSize: 12,
    color: colors.textSecondary,
    marginTop: -spacing.xs,
  },
  empty: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingVertical: spacing.xl,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 13,
    color: colors.textSecondary,
  },
  tokenList: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    overflow: 'hidden',
  },
  tokenRow: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  tokenMain: {
    gap: 3,
  },
  tokenTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  tokenName: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
    color: colors.text,
  },
  badge: {
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  badgeOn: {
    backgroundColor: colors.successSoft,
  },
  badgeOff: {
    backgroundColor: colors.dangerSoft,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '500',
  },
  badgeTextOn: {
    color: colors.success,
  },
  badgeTextOff: {
    color: colors.danger,
  },
  tokenKey: {
    fontSize: 12,
    color: colors.textSecondary,
    fontFamily: 'Menlo',
  },
  tokenMeta: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: colors.background,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    padding: spacing.lg,
    paddingBottom: spacing.xl,
    gap: spacing.md,
  },
  modalHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.text,
  },
  modalClose: {
    fontSize: 14,
    color: colors.textSecondary,
  },
  accountList: {
    gap: spacing.sm,
  },
  accountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.md,
  },
  accountMain: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  accountNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  accountName: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: '600',
    color: colors.text,
  },
  currentBadge: {
    fontSize: 11,
    color: colors.primary,
    backgroundColor: colors.primarySoft,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.sm,
    overflow: 'hidden',
  },
  accountHost: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  switchButton: {
    backgroundColor: colors.primary,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  switchButtonText: {
    fontSize: 13,
    color: '#ffffff',
    fontWeight: '600',
  },
  removeButton: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
  },
  removeButtonText: {
    fontSize: 13,
    color: colors.danger,
  },
  addAccountButton: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.primary,
    backgroundColor: colors.primarySoft,
  },
  addAccountText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.primary,
  },
});
