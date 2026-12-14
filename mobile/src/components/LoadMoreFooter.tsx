import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { colors, radius, spacing } from '../theme';

export type LoadMoreFooterProps = {
  /** 还有下一页时才有页脚；没有更多数据时整块隐藏。 */
  hasMore: boolean;
  loading: boolean;
  onPress: () => void;
};

/**
 * 分页列表共用的“加载更多”页脚。翻页只由用户手动触发：自动预取会把
 * new-api 的请求预算悄悄烧掉，限流时整个面板都会变慢。
 */
export default function LoadMoreFooter({
  hasMore,
  loading,
  onPress,
}: LoadMoreFooterProps) {
  if (!hasMore) {
    return null;
  }

  return (
    <View style={styles.footer}>
      {loading ? (
        <View style={styles.loading} testID="load-more-spinner">
          <ActivityIndicator color={colors.primary} />
          <Text style={styles.loadingText}>加载中…</Text>
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="加载更多"
          onPress={onPress}
          style={({ pressed }) => [styles.button, pressed && styles.pressed]}
        >
          <Text style={styles.text}>加载更多</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  footer: {
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  loading: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 44,
  },
  loadingText: {
    fontSize: 13,
    color: colors.textSecondary,
  },
  button: {
    minHeight: 44,
    minWidth: 120,
    paddingHorizontal: spacing.lg,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  pressed: {
    backgroundColor: colors.primarySoft,
  },
  text: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.primary,
  },
});
