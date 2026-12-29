const {
  ValidationErrorCategory,
  ValidationErrorSeverity,
  ValidationError,
} = require('@openactive/data-model-validator');
const { URL } = require('url');
const FeedLog = require('./feed-log');
const FeedPageChecker = require('./feed-page-checker');
const LastPageHelper = require('./helpers/last-page-helper');
const UrlHelper = require('./helpers/url-helper');
const RpdeErrorType = require('./errors/rpde-error-type');
const { version } = require('../package.json');

class FeedChecker {
  constructor(url, options = {}) {
    this.url = url;
    this.isLastPage = false;
    this.pageIndex = 0;
    this.log = new FeedLog(url);
    this.lastTimestamp = null;
    this.firstId = null;
    this.lastId = null;
    this.lastChangeNumber = null;
    this.lastCacheControl = null;
    this.logCallback = options.logCallback;
    this.isOrdersFeed = options.isOrdersFeed;
    this.pageChecker = new FeedPageChecker({
      logMessageCallback: (msg, extra) => this.logMessage(msg, extra),
    });

    this.userAgent = options.userAgent || `RPDE_Validator/${version} (+https://validator.openactive.io/rpde)`;
    this.pageLimit = 20;
    this.requestDelayMs = 0;
    this.timeoutMs = 10000;
    const overrideOptions = [
      'pageLimit',
      'requestDelayMs',
      'timeoutMs',
    ];

    for (const param of overrideOptions) {
      if (
        typeof options[param] === 'number'
        && !Number.isNaN(options[param])
      ) {
        this[param] = options[param];
      }
    }
  }

  logMessage(msg, extra = {}) {
    if (typeof this.logCallback === 'function') {
      this.logCallback(
        {
          percentage: this.percentageComplete(),
          verbosity: 1,
          ...extra,
          message: msg,
        },
      );
    }
  }

  percentageComplete() {
    return (this.pageIndex / (this.pageLimit + 1)) * 100;
  }

  addError(err) {
    this.log.addError(err);
  }

  walk(urlOverride) {
    const url = urlOverride || this.url;
    return this.load(url)
      .then((response) => {
        if (!response) {
          return null;
        }

        const {
          body,
          json,
          contentType,
          cacheControl,
          status,
        } = response;

        this.lastCacheControl = cacheControl;

        this.pageChecker.validateRpdePage({
          url,
          json,
          body,
          pageIndex: this.pageIndex,
          contentType,
          cacheControl,
          status,
          isOrdersFeed: this.isOrdersFeed,
          log: this.log,
        });

        if (typeof json !== 'object' || json === null) {
          return null;
        }

        const nextUrl = UrlHelper.deriveUrl(json.next, url);

        this.logMessage(
          `Next URL is ${nextUrl}`,
          {
            verbosity: 2,
          },
        );

        if (
          nextUrl === url
          && json.items instanceof Array
          && json.items.length === 0
        ) {
          this.isLastPage = true;
        }

        this.lastTimestamp = UrlHelper.getParam('afterTimestamp', json.next, url);
        this.lastChangeNumber = UrlHelper.getParam('afterChangeNumber', json.next, url);
        this.lastId = UrlHelper.getParam('afterId', json.next, url);
        if (this.firstId === null) {
          this.firstId = this.lastId;
        }

        this.pageIndex += 1;
        if (
          nextUrl !== url
          && UrlHelper.isUrl(nextUrl)
          && this.pageIndex < this.pageLimit
        ) {
          return new Promise(
            (resolve) => {
              if (this.requestDelayMs > 0) {
                this.logMessage(
                  `Waiting for ${this.requestDelayMs}ms before next request`,
                  {
                    verbosity: 2,
                  },
                );
              }
              setTimeout(resolve, this.requestDelayMs);
            },
          ).then(() => this.walk(nextUrl));
        }

        this.pageChecker.validateAfterWalk({
          url: this.url,
          json,
          pageIndex: this.pageIndex,
          cacheControl,
          isOrdersFeed: this.isOrdersFeed,
          isLastPage: this.isLastPage,
          log: this.log,
        });

        return this.testLastPage();
      });
  }

  testLastPage() {
    this.pageChecker.validatePreLastPage({
      url: this.url,
      lastTimestamp: this.lastTimestamp,
      lastId: this.lastId,
      lastChangeNumber: this.lastChangeNumber,
      cacheControl: this.lastCacheControl,
      isOrdersFeed: this.isOrdersFeed,
      log: this.log,
    });

    const currentUrl = new URL(this.url);
    let lastPageUrl = `${currentUrl.origin}${currentUrl.pathname}?`;
    let hasUrl = false;
    if (this.lastTimestamp !== null) {
      const value = LastPageHelper.calculateLastPageTimestamp(this.lastTimestamp);
      if (value !== null) {
        lastPageUrl = `${lastPageUrl}afterTimestamp=${value}`;
        if (this.firstId !== null) {
          lastPageUrl = `${lastPageUrl}&afterId=${this.firstId}`;
        }
        hasUrl = true;
      }
    } else if (this.lastChangeNumber !== null) {
      const value = LastPageHelper.calculateLastPageChangeNumber();
      if (value !== null) {
        lastPageUrl = `${lastPageUrl}afterChangeNumber=${value}`;
        hasUrl = true;
      }
    }

    if (hasUrl) {
      return this.load(lastPageUrl)
        .then((response) => {
          if (!response) {
            return null;
          }

          this.pageChecker.validateRpdePage({
            url: lastPageUrl,
            json: response.json,
            body: response.body,
            pageIndex: this.pageIndex,
            contentType: response.contentType,
            cacheControl: response.cacheControl,
            status: response.status,
            isOrdersFeed: this.isOrdersFeed,
            isLastPage: true,
            log: this.log,
          });

          if (
            typeof response.json === 'object'
            && response.json !== null
            && typeof response.json.next !== 'undefined'
          ) {
            const nextUrlRaw = UrlHelper.deriveUrl(response.json.next, lastPageUrl);

            return this.load(nextUrlRaw)
              .then((nextResponse) => {
                if (!nextResponse) {
                  return null;
                }

                this.pageChecker.validateRpdePage({
                  url: nextUrlRaw,
                  json: nextResponse.json,
                  body: nextResponse.body,
                  pageIndex: this.pageIndex,
                  contentType: nextResponse.contentType,
                  cacheControl: nextResponse.cacheControl,
                  status: nextResponse.status,
                  isOrdersFeed: this.isOrdersFeed,
                  isLastPage: true,
                  previousPage: {
                    url: lastPageUrl,
                    json: response.json,
                  },
                  log: this.log,
                });

                return null;
              });
          }
          return null;
        });
    }
    return null;
  }

  load(url) {
    this.logMessage(`Loading ${url}...`);
    this.log.addPage(url);
    const options = {
      headers: {
        'User-Agent': this.userAgent,
      },
    };
    let res;
    return UrlHelper.fetch(url, options, this.timeoutMs).then(
      (response) => {
        this.logMessage(`Loaded ${url}`);
        res = response;
        return res.text();
      },
    ).then(
      (body) => {
        let json;
        try {
          json = JSON.parse(body);
        } catch (e) {
          json = null;
        }
        return {
          body,
          json,
          contentType: res.headers.get('content-type'),
          cacheControl: res.headers.get('cache-control'),
          status: res.status,
        };
      },
    ).catch(
      (e) => {
        if (e.name === 'TimeoutError') {
          this.log.addPageError(
            url,
            new ValidationError(
              {
                category: ValidationErrorCategory.INTERNAL,
                type: RpdeErrorType.HTTP_ERROR,
                severity: ValidationErrorSeverity.FAILURE,
                message: e.message,
              },
            ),
          );
        }
        return undefined;
      },
    );
  }
}

module.exports = FeedChecker;
