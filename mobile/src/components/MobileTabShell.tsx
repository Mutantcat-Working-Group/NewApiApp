import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '../theme';
import MobileTabBar from './MobileTabBar';
import type { MobileTab } from './MobileTabBar';

export type MobileTabShellProps = {
  activeTab: MobileTab;
  onTabChange: (tab: MobileTab) => void;
  showChannels: boolean;
  renderScreen: (tab: MobileTab) => ReactNode;
};

const TAB_ORDER: MobileTab[] = ['dashboard', 'keys', 'logs', 'channels'];

export default function MobileTabShell({
  activeTab,
  onTabChange,
  showChannels,
  renderScreen,
}: MobileTabShellProps) {
  const insets = useSafeAreaInsets();
  const normalizedActiveTab =
    activeTab === 'channels' && !showChannels ? 'dashboard' : activeTab;
  const [visitedTabs, setVisitedTabs] = useState<MobileTab[]>(() => [
    normalizedActiveTab,
  ]);

  useEffect(() => {
    setVisitedTabs(previous =>
      previous.includes(normalizedActiveTab)
        ? previous
        : [...previous, normalizedActiveTab],
    );
  }, [normalizedActiveTab]);

  function selectTab(tab: MobileTab) {
    if (tab === 'channels' && !showChannels) {
      return;
    }
    setVisitedTabs(previous =>
      previous.includes(tab) ? previous : [...previous, tab],
    );
    onTabChange(tab);
  }

  const renderedTabs = TAB_ORDER.filter(
    tab =>
      (visitedTabs.includes(tab) || tab === normalizedActiveTab) &&
      (showChannels || tab !== 'channels'),
  );

  return (
    <View style={[styles.shell, { paddingBottom: insets.bottom }]}>
      <View style={styles.screens}>
        {renderedTabs.map(tab => (
          <View
            key={tab}
            testID={`mobile-screen-${tab}`}
            style={[
              styles.screen,
              tab === normalizedActiveTab
                ? styles.activeScreen
                : styles.hiddenScreen,
            ]}
          >
            {renderScreen(tab)}
          </View>
        ))}
      </View>
      <MobileTabBar
        activeTab={normalizedActiveTab}
        onTabChange={selectTab}
        showChannels={showChannels}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  shell: {
    flex: 1,
    backgroundColor: colors.background,
  },
  screens: {
    flex: 1,
    minHeight: 0,
  },
  screen: {
    flex: 1,
    minHeight: 0,
  },
  activeScreen: {
    display: 'flex',
  },
  hiddenScreen: {
    display: 'none',
  },
});
