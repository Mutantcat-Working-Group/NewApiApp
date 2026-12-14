import {
  AccessibilityInfo,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, radius, spacing } from '../theme';

export type MobileTab = 'dashboard' | 'keys' | 'logs' | 'channels';

type MobileTabBarProps = {
  activeTab: MobileTab;
  onTabChange: (tab: MobileTab) => void;
  showChannels: boolean;
};

const TABS: { id: MobileTab; label: string }[] = [
  { id: 'dashboard', label: '看板' },
  { id: 'keys', label: '密钥' },
  { id: 'logs', label: '日志' },
  { id: 'channels', label: '渠道' },
];

/**
 * 安全区归属：底部安全区归标签栏（不是外层 MobileTabShell）。给自己加
 * paddingBottom，标签栏底色才能一直铺到 home indicator 底下，同时内容区
 * 只按自己的视觉留白收尾，不会和壳层重复内缩。顶部安全区不在这里处理。
 */
export default function MobileTabBar({
  activeTab,
  onTabChange,
  showChannels,
}: MobileTabBarProps) {
  const insets = useSafeAreaInsets();

  function selectTab(tab: { id: MobileTab; label: string }) {
    if (tab.id === activeTab) {
      return;
    }
    // 读屏用户按下 tab 后没有整页刷新的反馈，这里主动播报一次新页名字。
    AccessibilityInfo.announceForAccessibility(tab.label);
    onTabChange(tab.id);
  }

  return (
    <View
      testID="mobile-tab-bar"
      accessibilityRole="tablist"
      style={[styles.bar, { paddingBottom: insets.bottom }]}
    >
      {TABS.filter(tab => showChannels || tab.id !== 'channels').map(tab => {
        const selected = tab.id === activeTab;
        return (
          <Pressable
            key={tab.id}
            accessibilityRole="tab"
            accessibilityLabel={tab.label}
            accessibilityState={{ selected }}
            onPress={() => selectTab(tab)}
            style={({ pressed }) => [styles.tab, pressed && styles.pressed]}
            testID={`mobile-tab-${tab.id}`}
          >
            <View
              style={[styles.indicator, selected && styles.selectedIndicator]}
            />
            <Text style={[styles.label, selected && styles.selectedLabel]}>
              {tab.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    backgroundColor: colors.surface,
    paddingTop: spacing.sm,
    paddingHorizontal: spacing.sm,
  },
  tab: {
    flex: 1,
    minHeight: 52,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    borderRadius: radius.md,
  },
  pressed: {
    backgroundColor: colors.primarySoft,
  },
  indicator: {
    width: 18,
    height: 3,
    borderRadius: radius.sm,
    backgroundColor: 'transparent',
  },
  selectedIndicator: {
    backgroundColor: colors.primary,
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  selectedLabel: {
    color: colors.primary,
  },
});
