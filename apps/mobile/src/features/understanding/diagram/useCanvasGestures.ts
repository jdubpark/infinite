import { useCallback, useEffect, useMemo, useState } from "react";
import { Animated, PanResponder, type GestureResponderEvent, type GestureResponderHandlers, type ViewStyle } from "react-native";

type CanvasSize = {
  contentWidth: number;
  contentHeight: number;
  frameWidth: number;
  frameHeight: number;
  frameOrigin?: Point;
  start?: { x: number; y: number; scale: number };
};
type Point = { x: number; y: number };
type TouchPoint = Point & { pageX: number; pageY: number };
type GestureState = {
  mode: "pan" | "pinch" | null;
  x: number;
  y: number;
  scale: number;
  scaleChanged: boolean;
  panStart: Point;
  panOrigin: Point;
  pinchStart: Point;
  pinchDistance: number;
  pinchScale: number;
  pinchOrigin: Point;
};

class GestureStateStore {
  private value: GestureState = {
    mode: null,
    x: 0,
    y: 0,
    scale: 1,
    scaleChanged: false,
    panStart: { x: 0, y: 0 },
    panOrigin: { x: 0, y: 0 },
    pinchStart: { x: 0, y: 0 },
    pinchDistance: 0,
    pinchScale: 1,
    pinchOrigin: { x: 0, y: 0 },
  };

  read(): GestureState { return this.value; }

  update(change: Partial<GestureState>): void {
    this.value = { ...this.value, ...change };
  }
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 3;
const MAX_FIT_SCALE = 1.6;
const ZOOM_STOPS = [0.5, 0.75, 1, 1.5, 2, 3];
const MOVE_THRESHOLD = 5;
const ORIGIN = { x: 0, y: 0 };

function clampScale(value: number, minScale: number): number {
  return Math.max(minScale, Math.min(MAX_SCALE, value));
}

function constrain(offset: number, frame: number, content: number): number {
  const space = frame - content;
  return space >= 0 ? space / 2 : Math.max(space, Math.min(0, offset));
}

function touchPoints(event: GestureResponderEvent): TouchPoint[] {
  return event.nativeEvent.touches.map(touch => ({
    x: touch.pageX,
    y: touch.pageY,
    pageX: touch.pageX,
    pageY: touch.pageY,
  }));
}

function midpoint(points: TouchPoint[]): Point {
  return {
    x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
    y: points.reduce((sum, point) => sum + point.y, 0) / points.length,
  };
}

function distance(points: TouchPoint[]): number {
  if (points.length < 2) return 0;
  const dx = points[1]!.x - points[0]!.x;
  const dy = points[1]!.y - points[0]!.y;
  return Math.sqrt(dx * dx + dy * dy);
}

function localPoint(point: Point, origin: Point): Point {
  return { x: point.x - origin.x, y: point.y - origin.y };
}

export function useCanvasGestures({ contentWidth, contentHeight, frameWidth, frameHeight, frameOrigin = ORIGIN, start }: CanvasSize): {
  panHandlers: GestureResponderHandlers;
  transform: Animated.AnimatedProps<ViewStyle>["transform"];
  scale: Animated.Value;
  zoomPercent: number;
  canZoomIn: boolean;
  canZoomOut: boolean;
  zoomIn(): void;
  zoomOut(): void;
  reset(): void;
} {
  const [translateX] = useState(() => new Animated.Value(0));
  const [translateY] = useState(() => new Animated.Value(0));
  const [scale] = useState(() => new Animated.Value(1));
  const [state] = useState(() => new GestureStateStore());
  const { x: startX, y: startY, scale: startScale } = start ?? { x: 0, y: 0, scale: 0 };
  const sizeKey = `${contentWidth}x${contentHeight}@${frameWidth}x${frameHeight}/${startX},${startY},${startScale}`;
  const [zoomState, setZoomState] = useState<{ sizeKey: string; value: number | null }>({ sizeKey, value: null });
  if (zoomState.sizeKey !== sizeKey) {
    setZoomState({ sizeKey, value: null });
  }

  const fitScale = contentWidth > 0 && contentHeight > 0 && frameWidth > 0 && frameHeight > 0
    ? Math.min(MAX_FIT_SCALE, frameWidth / contentWidth, frameHeight / contentHeight)
    : 1;
  const initialScale = Math.max(fitScale, startScale);
  const minScale = Math.min(MIN_SCALE, fitScale);
  const currentDisplayScale = zoomState.sizeKey === sizeKey && zoomState.value !== null ? zoomState.value : initialScale;

  const setTransform = useCallback((offsetX: number, offsetY: number, nextScale: number) => {
    const x = constrain(offsetX, frameWidth, contentWidth * nextScale);
    const y = constrain(offsetY, frameHeight, contentHeight * nextScale);
    state.update({ x, y, scale: nextScale });
    translateX.setValue(x);
    translateY.setValue(y);
    scale.setValue(nextScale);
  }, [contentHeight, contentWidth, frameHeight, frameWidth, scale, state, translateX, translateY]);

  useEffect(() => {
    state.update({ mode: null, scaleChanged: false });
    setTransform(frameWidth / 2 - startX * initialScale, frameHeight / 2 - startY * initialScale, initialScale);
  }, [frameHeight, frameWidth, initialScale, setTransform, startX, startY, state]);

  const reset = useCallback(() => {
    state.update({ mode: null, scaleChanged: false });
    setTransform(0, 0, fitScale);
    setZoomState({ sizeKey, value: fitScale });
  }, [fitScale, setTransform, sizeKey, state]);

  const zoomTo = useCallback((targetScale: number) => {
    const current = state.read();
    const nextScale = clampScale(targetScale, minScale);
    if (Math.abs(nextScale - current.scale) < 0.001) return;
    const centerX = frameWidth / 2;
    const centerY = frameHeight / 2;
    const anchorX = (centerX - current.x) / current.scale;
    const anchorY = (centerY - current.y) / current.scale;
    setTransform(centerX - anchorX * nextScale, centerY - anchorY * nextScale, nextScale);
    setZoomState({ sizeKey, value: nextScale });
  }, [frameHeight, frameWidth, minScale, setTransform, sizeKey, state]);

  const zoomIn = useCallback(() => {
    const current = state.read().scale;
    const next = ZOOM_STOPS.find(stop => stop > current + 0.02) ?? MAX_SCALE;
    zoomTo(next);
  }, [state, zoomTo]);

  const zoomOut = useCallback(() => {
    const current = state.read().scale;
    const candidates = [...(minScale < ZOOM_STOPS[0]! ? [minScale] : []), ...ZOOM_STOPS];
    let next = minScale;
    for (const stop of candidates) if (stop < current - 0.02) next = stop;
    zoomTo(next);
  }, [minScale, state, zoomTo]);

  const panHandlers = useMemo(() => {
    const startPan = (points: TouchPoint[], initialPoint?: Point) => {
      if (points.length === 0) return;
      const current = state.read();
      state.update({
        mode: "pan",
        panStart: initialPoint ?? { x: points[0]!.pageX, y: points[0]!.pageY },
        panOrigin: { x: current.x, y: current.y },
      });
    };

    const startPinch = (points: TouchPoint[]) => {
      if (points.length < 2) return;
      const current = state.read();
      state.update({
        mode: "pinch",
        pinchStart: localPoint(midpoint(points), frameOrigin),
        pinchDistance: Math.max(1, distance(points)),
        pinchScale: current.scale,
        pinchOrigin: { x: current.x, y: current.y },
      });
    };

    const move = (event: GestureResponderEvent) => {
      const points = touchPoints(event);
      if (points.length >= 2) {
        if (state.read().mode !== "pinch") startPinch(points);
        const center = localPoint(midpoint(points), frameOrigin);
        const current = state.read();
        const nextScale = clampScale(current.pinchScale * distance(points) / current.pinchDistance, minScale);
        const anchorX = (current.pinchStart.x - current.pinchOrigin.x) / current.pinchScale;
        const anchorY = (current.pinchStart.y - current.pinchOrigin.y) / current.pinchScale;
        state.update({ scaleChanged: true });
        setTransform(center.x - anchorX * nextScale, center.y - anchorY * nextScale, nextScale);
        return;
      }

      if (points.length === 1) {
        if (state.read().mode !== "pan") startPan(points);
        const point = points[0]!;
        const current = state.read();
        setTransform(
          current.panOrigin.x + point.pageX - current.panStart.x,
          current.panOrigin.y + point.pageY - current.panStart.y,
          current.scale,
        );
      }
    };

    const finishGesture = () => {
      const current = state.read();
      const shouldPublish = current.scaleChanged;
      const endedScale = current.scale;
      state.update({ mode: null, scaleChanged: false });
      if (shouldPublish) setZoomState({ sizeKey, value: endedScale });
    };

    const shouldMove = (event: GestureResponderEvent, gesture: { dx: number; dy: number }) =>
      event.nativeEvent.touches.length > 1 || Math.abs(gesture.dx) > MOVE_THRESHOLD || Math.abs(gesture.dy) > MOVE_THRESHOLD;

    return PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponderCapture: shouldMove,
      onMoveShouldSetPanResponder: shouldMove,
      onPanResponderGrant: (event, gesture) => {
        const points = touchPoints(event);
        if (points.length >= 2) startPinch(points);
        else startPan(points, { x: gesture.x0, y: gesture.y0 });
      },
      onPanResponderMove: move,
      onPanResponderRelease: finishGesture,
      onPanResponderTerminate: finishGesture,
      onPanResponderTerminationRequest: () => false,
    }).panHandlers;
  }, [frameOrigin, minScale, setTransform, sizeKey, state]);

  const transform = useMemo<Animated.AnimatedProps<ViewStyle>["transform"]>(() => [
    { translateX },
    { translateY },
    { scale },
  ], [scale, translateX, translateY]);

  return {
    panHandlers,
    transform,
    scale,
    zoomPercent: Math.round(currentDisplayScale * 100),
    canZoomIn: currentDisplayScale < MAX_SCALE - 0.02,
    canZoomOut: currentDisplayScale > minScale + 0.02,
    zoomIn,
    zoomOut,
    reset,
  };
}
