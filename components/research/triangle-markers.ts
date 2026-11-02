import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitive, SeriesAttachedParameter, Time } from "lightweight-charts";

const HALF_WIDTH = 5;
const HEIGHT = 9;
/** Gap between the price line and the triangle's tip. */
const OFFSET = 8;

export interface TrianglePoint {
  time: string;
  value: number;
}

/**
 * Upward triangles under the price line. The chart library's own markers only offer circles,
 * squares, and arrows. Clicks are handled by the chart's click handler, which matches on bar date.
 */
export class TriangleMarkers implements ISeriesPrimitive<Time> {
  private points: TrianglePoint[] = [];
  private attachedTo: SeriesAttachedParameter<Time> | null = null;
  private readonly view: IPrimitivePaneView;

  constructor(private readonly color: string) {
    const renderer: IPrimitivePaneRenderer = {
      draw: (target) => {
        const at = this.attachedTo;
        if (!at) return;
        const timeScale = at.chart.timeScale();
        target.useMediaCoordinateSpace(({ context }) => {
          context.fillStyle = this.color;
          for (const p of this.points) {
            const x = timeScale.timeToCoordinate(p.time);
            const y = at.series.priceToCoordinate(p.value);
            if (x == null || y == null) continue;
            const tip = y + OFFSET;
            context.beginPath();
            context.moveTo(x, tip);
            context.lineTo(x + HALF_WIDTH, tip + HEIGHT);
            context.lineTo(x - HALF_WIDTH, tip + HEIGHT);
            context.closePath();
            context.fill();
          }
        });
      },
    };
    this.view = { renderer: () => renderer };
  }

  attached(param: SeriesAttachedParameter<Time>): void {
    this.attachedTo = param;
  }

  detached(): void {
    this.attachedTo = null;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view];
  }

  setPoints(points: TrianglePoint[]): void {
    this.points = points;
    this.attachedTo?.requestUpdate();
  }
}
