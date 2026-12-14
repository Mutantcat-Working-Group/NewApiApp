import type { ReactNode } from 'react';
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

type TabIconProps = {
  id: MobileTab;
  color: string;
};

/** 纯 View 形状，避免为了四个小图标引入图标库或原生依赖。 */
function TabIcon({ id, color }: TabIconProps) {
  let shape: ReactNode;
  switch (id) {
    case 'dashboard':
      shape = (
        <View style={styles.dashboardGrid}>
          <View style={[styles.gridCell, { backgroundColor: color }]} />
          <View style={[styles.gridCell, { backgroundColor: color }]} />
          <View style={[styles.gridCell, { backgroundColor: color }]} />
          <View style={[styles.gridCell, { backgroundColor: color }]} />
        </View>
      );
      break;
    case 'keys':
      shape = (
        <View style={styles.key}>
          <View style={[styles.keyRing, { borderColor: color }]} />
          <View style={[styles.keyStem, { backgroundColor: color }]} />
          <View style={[styles.keyTooth, { backgroundColor: color }]} />
          <View
            style={[
              styles.keyTooth,
              styles.keyToothSecond,
              { backgroundColor: color },
            ]}
          />
        </View>
      );
      break;
    case 'logs':
      shape = (
        <View style={styles.logDocument}>
          <View style={[styles.logPage, { borderColor: color }]}>
            <View style={[styles.logLine, { backgroundColor: color }]} />
            <View
              style={[
                styles.logLine,
                styles.logLineShort,
                { backgroundColor: color },
              ]}
            />
            <View style={[styles.logLine, { backgroundColor: color }]} />
          </View>
        </View>
      );
      break;
    case 'channels':
      shape = (
        <View style={styles.channelBars}>
          <View
            style={[
              styles.channelBar,
              styles.channelBarShort,
              { backgroundColor: color },
            ]}
          />
          <View
            style={[
              styles.channelBar,
              styles.channelBarTall,
              { backgroundColor: color },
            ]}
          />
          <View
            style={[
              styles.channelBar,
              styles.channelBarMedium,
              { backgroundColor: color },
            ]}
          />
        </View>
      );
      break;
  }

  return (
    <View
      testID={`mobile-tab-icon-${id}`}
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.icon}
    >
      {shape}
    </View>
  );
}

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
            <TabIcon
              id={tab.id}
              color={selected ? colors.primary : colors.textSecondary}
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
  icon: {
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dashboardGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 2,
  },
  gridCell: {
    width: 9,
    height: 9,
    borderRadius: 2,
  },
  key: {
    width: 20,
    height: 20,
  },
  keyRing: {
    position: 'absolute',
    top: 5,
    left: 0,
    width: 9,
    height: 9,
    borderWidth: 2,
    borderRadius: 5,
  },
  keyStem: {
    position: 'absolute',
    top: 9,
    left: 7,
    width: 13,
    height: 2,
    borderRadius: 1,
  },
  keyTooth: {
    position: 'absolute',
    top: 11,
    left: 13,
    width: 2,
    height: 4,
    borderRadius: 1,
  },
  keyToothSecond: {
    left: 17,
  },
  logDocument: {
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  logPage: {
    width: 14,
    height: 18,
    borderWidth: 2,
    borderRadius: 2,
    paddingHorizontal: 2,
    paddingTop: 3,
    gap: 2,
  },
  logLine: {
    width: 6,
    height: 2,
    borderRadius: 1,
  },
  logLineShort: {
    width: 4,
  },
  channelBars: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 3,
  },
  channelBar: {
    width: 4,
    borderRadius: 2,
  },
  channelBarShort: {
    height: 8,
  },
  channelBarMedium: {
    height: 14,
  },
  channelBarTall: {
    height: 20,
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
