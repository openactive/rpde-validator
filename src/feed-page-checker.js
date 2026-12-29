const { parse: parseCacheControlHeader } = require('cache-parser');
const FeedLog = require('./feed-log');
const RpdeNode = require('./rpde-node');
const Rules = require('./rules');
const UrlHelper = require('./helpers/url-helper');

function checkIsItemDuplicationPermissible(cacheControl, isInitialHarvestComplete) {
  // Item duplication is only permissible if Test Suite harvesting is complete (and therefore state change is expected within the underlying booking system), or if RPDE page caching is in place
  const cacheControlComponents = parseCacheControlHeader(cacheControl) || {};
  return isInitialHarvestComplete || cacheControlComponents.public;
}

class FeedPageChecker {
  constructor(options = {}) {
    this.logMessageCallback = options.logMessageCallback;
    this.httpRules = [];
    this.pageRules = [];
    this.preLastPageRules = [];
    this.lastPageRules = [];

    for (let index = 0; index < Rules.http.length; index += 1) {
      this.httpRules.push(new Rules.http[index]());
    }
    for (let index = 0; index < Rules.page.length; index += 1) {
      this.pageRules.push(new Rules.page[index]());
    }
    for (let index = 0; index < Rules.preLastPage.length; index += 1) {
      this.preLastPageRules.push(new Rules.preLastPage[index]());
    }
    for (let index = 0; index < Rules.lastPage.length; index += 1) {
      this.lastPageRules.push(new Rules.lastPage[index]());
    }
  }

  logMessage(msg, extra = {}) {
    if (typeof this.logMessageCallback === 'function') {
      this.logMessageCallback(msg, extra);
    }
  }

  validateRpdePage({
    url,
    json,
    body,
    pageIndex,
    contentType,
    cacheControl,
    status,
    isInitialHarvestComplete,
    isOrdersFeed,
    isLastPage: isLastPageOverride,
    previousPage,
    log: existingLog,
  }) {
    const log = existingLog || new FeedLog(url);

    const isValidJsonObject = typeof json === 'object' && json !== null;

    const isLastPage = Boolean(isLastPageOverride) || (
      isValidJsonObject
      && UrlHelper.deriveUrl(json.next, url) === url
      && json.items instanceof Array
      && json.items.length === 0
    );

    if (isLastPage && !isLastPageOverride) {
      this.logMessage(
        `${url} is the last page`,
        {
          verbosity: 3,
        },
      );
    }

    const isItemDuplicationPermissible = checkIsItemDuplicationPermissible(
      cacheControl,
      isInitialHarvestComplete,
    );

    if (isValidJsonObject) {
      const node = new RpdeNode(
        url,
        json,
        log,
        pageIndex,
        isLastPage,
        isItemDuplicationPermissible,
        isOrdersFeed,
      );

      if (previousPage) {
        node.previousNode = new RpdeNode(
          previousPage.url,
          previousPage.json,
          log,
          pageIndex,
          isLastPage,
          isItemDuplicationPermissible,
          isOrdersFeed,
        );
      }

      if (isLastPage) {
        this.logMessage(`Applying last page rules to ${url}`);

        for (const rule of this.lastPageRules) {
          this.logMessage(
            `Applying rule ${rule.meta.name} to ${url}`,
            {
              verbosity: 2,
            },
          );
          rule.validate(node);
        }
      } else {
        this.logMessage(`Applying page rules to ${url}`);

        for (const rule of this.pageRules) {
          this.logMessage(
            `Applying rule ${rule.meta.name} to ${url}`,
            {
              verbosity: 2,
            },
          );
          rule.validate(node);
        }
      }
    }

    const rawNode = new RpdeNode(
      url,
      {
        contentType,
        cacheControl,
        status,
        body: typeof body !== 'undefined' ? body : json,
      },
      log,
      undefined,
      isLastPage,
      isItemDuplicationPermissible,
      isOrdersFeed,
    );

    this.logMessage(`Applying HTTP rules to ${url}`);

    for (const rule of this.httpRules) {
      this.logMessage(
        `Applying rule ${rule.meta.name} to ${url}`,
        {
          verbosity: 2,
        },
      );
      rule.validate(rawNode);
    }

    return log.pages.flatMap((page) => page.errors).filter((error) => error.severity === 'failure');
  }

  validateAfterWalk({
    url,
    json,
    pageIndex,
    cacheControl,
    isInitialHarvestComplete,
    isOrdersFeed,
    isLastPage,
    log: existingLog,
  }) {
    const log = existingLog || new FeedLog(url);

    const isItemDuplicationPermissible = checkIsItemDuplicationPermissible(
      cacheControl,
      isInitialHarvestComplete,
    );

    const afterNode = new RpdeNode(
      url,
      json,
      log,
      pageIndex,
      isLastPage,
      isItemDuplicationPermissible,
      isOrdersFeed,
    );

    for (const rule of this.pageRules) {
      rule.after(afterNode);
    }

    return log.pages.flatMap((page) => page.errors).filter((error) => error.severity === 'failure');
  }

  validatePreLastPage({
    url,
    lastTimestamp,
    lastId,
    lastChangeNumber,
    cacheControl,
    isInitialHarvestComplete,
    isOrdersFeed,
    log: existingLog,
  }) {
    const log = existingLog || new FeedLog(url);

    const isItemDuplicationPermissible = checkIsItemDuplicationPermissible(
      cacheControl,
      isInitialHarvestComplete,
    );

    const preNode = new RpdeNode(
      url,
      {
        lastTimestamp,
        lastId,
        lastChangeNumber,
      },
      log,
      undefined,
      undefined,
      isItemDuplicationPermissible,
      isOrdersFeed,
    );

    this.logMessage(`Applying pre last page rules to ${url}`);

    for (const rule of this.preLastPageRules) {
      this.logMessage(
        `Applying rule ${rule.meta.name}`,
        {
          verbosity: 2,
        },
      );
      rule.validate(preNode);
    }

    return log.pages.flatMap((page) => page.errors).filter((error) => error.severity === 'failure');
  }
}

module.exports = FeedPageChecker;
