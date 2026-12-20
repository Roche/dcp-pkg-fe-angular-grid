import {
  ApplicationRef,
  Component,
  ErrorHandler,
  importProvidersFrom,
  provideZoneChangeDetection,
  reflectComponentType,
  ViewEncapsulation
} from '@angular/core';
import { createApplication } from '@angular/platform-browser';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { GridService } from '@open-dcp/grid';
import { GridColumn } from '../models/grid.models';
import { FilterComponentService } from '../services/filter-component.service';
import { FilterOperatorService } from '../services/filter-operator.service';
import { DateTimeFilterComponent } from './filters/date-time-filter.component';
import { DcpTableComponent } from './grid/grid.component';

describe('DateTimeFilterComponent', () => {
  it('declares and applies the supplied default operator', () => {
    const componentMetadata = reflectComponentType(DateTimeFilterComponent);
    expect(componentMetadata?.inputs.some(input => input.templateName === 'defaultOperator')).toBeTrue();

    const translateService = jasmine.createSpyObj<TranslateService>(
      'TranslateService',
      ['instant', 'setTranslation']
    );
    translateService.instant.and.callFake((key: string) => key);

    const component = new DateTimeFilterComponent(
      new FilterOperatorService(translateService),
      new FilterComponentService()
    );
    component.defaultOperator = 'between';
    component.ngOnInit();

    expect(component.operatorValue).toBe('between');

    component.resetFilter();

    expect(component.operatorValue).toBe('between');
    component.ngOnDestroy();
  });
});

// The stylesheet default of .dcp-table-container in @open-dcp/angular-styles (grid/_grid.scss) is 400px, which the
// bound [height] must override. The cell height matches [elementHeight].
@Component({
  selector: 'odcp-grid-bound-height-host',
  standalone: true,
  imports: [DcpTableComponent],
  encapsulation: ViewEncapsulation.None,
  styles: [`
    .dcp-table-container { height: 400px; overflow-y: auto; }
    .dcp-table-container table { border-spacing: 0; }
    .dcp-table-container td { height: 40px; padding: 0; }
  `],
  template: '<odcp-grid [rows]="rows" [columns]="columns" [elementHeight]="40" [height]="800"></odcp-grid>'
})
class BoundHeightHostComponent {
  rows: Record<string, any>[] = Array.from({ length: 100 }, (_, id) => ({ id }));
  columns: GridColumn[] = [{ key: 'id', label: 'ID', type: 'integer' }];
}

describe('DcpTableComponent', () => {
  const dataRows = 'tbody > tr:not(.firstRow):not(.lastRow)';
  let hostElement: HTMLElement;
  let appRef: ApplicationRef | undefined;

  beforeEach(() => {
    hostElement = document.createElement('div');
    document.body.appendChild(hostElement);
  });

  afterEach(() => {
    appRef?.destroy();
    hostElement.remove();
  });

  // Bootstraps a real application (like a consumer app), so the first change detection applies the bound [height]
  // and runs the dev-mode check that reports NG0100.
  it('measures the bound [height] and renders its rows on the first change detection', async () => {
    const attachContainer = GridService.prototype.attachContainer;
    const measuredHeights: number[] = [];
    spyOn(GridService.prototype, 'attachContainer').and.callFake(function (this: GridService, container: HTMLElement) {
      measuredHeights.push(container.clientHeight);
      attachContainer.call(this, container);
    });
    const errors: unknown[] = [];

    appRef = await createApplication({
      providers: [
        provideZoneChangeDetection(),
        importProvidersFrom(TranslateModule.forRoot()),
        { provide: ErrorHandler, useValue: { handleError: (error: unknown) => errors.push(error) } }
      ]
    });
    const host = appRef.bootstrap(BoundHeightHostComponent, hostElement);

    expect(errors).toEqual([]);
    expect(measuredHeights).toEqual([800]);
    expect(hostElement.querySelector<HTMLElement>('.dcp-table-container')?.clientHeight).toBe(800);
    expect(hostElement.querySelectorAll(dataRows).length).toBe(20);

    host.instance.rows = [{ id: 'updated-1' }, { id: 'updated-2' }];
    appRef.tick();

    expect(errors).toEqual([]);
    expect(hostElement.querySelectorAll(dataRows).length).toBe(2);
  });
});
