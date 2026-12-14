import { Pressable, StyleSheet, Text, View } from 'react-native';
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

export default function MobileTabBar({
  activeTab,
  onTabChange,
  showChannels,
}: MobileTabBarProps) {
  return (
    <View accessibilityRole="tablist" style={styles.bar}>
      {TABS.filter(tab => showChannels || tab.id !== 'channels').map(tab => {
        const selected = tab.id === activeTab;
        return (
          <Pressable
            key={tab.id}
            accessibilityRole="button"
            accessibilityLabel={tab.label}
            accessibilityState={{ selected }}
            onPress={() => onTabChange(tab.id)}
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
