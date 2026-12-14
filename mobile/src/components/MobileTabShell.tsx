import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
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

/**
 * 安全区归属：底部安全区由 MobileTabBar 承担（标签栏底色一直铺到 home
 * indicator 底下）。本壳层不加底部内边距，各屏幕的内容也只留自己的视觉留白，
 * 否则内容会被壳层和标签栏各顶一次。顶部安全区仍由各屏幕自己处理。
 */
export default function MobileTabShell({
  activeTab,
  onTabChange,
  showChannels,
  renderScreen,
}: MobileTabShellProps) {
  const normalizedActiveTab =
    activeTab === 'channels' && !showChannels ? 'dashboard' : activeTab;
  // 访问过的屏幕保持挂载，但只有真的成为过活动页的 tab 才会记进这里（不预取）。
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
    onTabChange(tab);
  }

  const renderedTabs = TAB_ORDER.filter(
    tab =>
      // 活动页总要在本轮就画出来，不能等 effect 把它记成“访问过”。
      (visitedTabs.includes(tab) || tab === normalizedActiveTab) &&
      (showChannels || tab !== 'channels'),
  );

  return (
    <View testID="mobile-tab-shell" style={styles.shell}>
      <View style={styles.screens}>
        {renderedTabs.map(tab => {
          const isActive = tab === normalizedActiveTab;
          return (
            <View
              key={tab}
              testID={`mobile-screen-${tab}`}
              // 停放的屏幕只是 display:none，读屏依然会扫到里面的节点；
              // 显式隐藏，并按 iOS/Android 两套属性各声明一次。
              accessibilityElementsHidden={!isActive}
              importantForAccessibility={
                isActive ? 'auto' : 'no-hide-descendants'
              }
              style={[
                styles.screen,
                isActive ? styles.activeScreen : styles.hiddenScreen,
              ]}
            >
              {renderScreen(tab)}
            </View>
          );
        })}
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
