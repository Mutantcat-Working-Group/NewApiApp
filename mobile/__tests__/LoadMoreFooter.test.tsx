import React from 'react';
import { ActivityIndicator, Text } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import LoadMoreFooter from '../src/components/LoadMoreFooter';

function renderFooter(props: {
  hasMore: boolean;
  loading: boolean;
  onPress: () => void;
}): ReactTestRenderer.ReactTestRenderer {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  ReactTestRenderer.act(() => {
    tree = ReactTestRenderer.create(<LoadMoreFooter {...props} />);
  });
  return tree!;
}

test('没有更多数据时整个页脚都不渲染', () => {
  const tree = renderFooter({
    hasMore: false,
    loading: false,
    onPress: () => undefined,
  });
  expect(tree.root.findAllByType(Text)).toHaveLength(0);
  expect(tree.root.findAllByType(ActivityIndicator)).toHaveLength(0);
});

test('加载中显示转圈而不是按钮', () => {
  const tree = renderFooter({
    hasMore: true,
    loading: true,
    onPress: () => undefined,
  });
  expect(tree.root.findAllByType(ActivityIndicator)).toHaveLength(1);
  expect(
    tree.root.findAllByProps({ accessibilityLabel: '加载更多' }),
  ).toHaveLength(0);
});

test('点击“加载更多”触发翻页', () => {
  const onPress = jest.fn();
  const tree = renderFooter({ hasMore: true, loading: false, onPress });
  const button = tree.root.findByProps({ accessibilityLabel: '加载更多' });
  expect(button.props.accessibilityRole).toBe('button');
  ReactTestRenderer.act(() => button.props.onPress());
  expect(onPress).toHaveBeenCalledTimes(1);
});
