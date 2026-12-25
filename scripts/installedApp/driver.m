// The hands of scripts/check-installed-app.js inside an installed Melo.app.
//
// Pressing a window's close button from outside needs the Accessibility
// permission. This library does it from inside instead: the check compiles it,
// loads it into the one Melo it starts (DYLD_INSERT_LIBRARIES) and talks to it
// over file descriptor 3, one JSON object per line. The product contains no part
// of it, and a Melo that the user starts never loads it.
#import <AppKit/AppKit.h>
#import <UserNotifications/UserNotifications.h>
#import <WebKit/WebKit.h>
#include <fcntl.h>
#include <signal.h>
#include <unistd.h>

static const int CHANNEL = 3;

static void answer(NSNumber *serial, NSDictionary *value) {
  NSMutableDictionary *row = [value mutableCopy];
  row[@"id"] = serial;
  NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:row options:0 error:nil] mutableCopy];
  [line appendBytes:"\n" length:1];
  const char *bytes = line.bytes;
  for (size_t sent = 0; sent < line.length;) {
    ssize_t count = write(CHANNEL, bytes + sent, line.length - sent);
    if (count <= 0) return;
    sent += (size_t)count;
  }
}

// Also while a question is on screen: a modal session runs the main loop in a mode of its own.
static void onMain(dispatch_block_t block) {
  NSArray *modes = @[(__bridge NSString *)kCFRunLoopCommonModes, NSModalPanelRunLoopMode];
  CFRunLoopPerformBlock(CFRunLoopGetMain(), (__bridge CFArrayRef)modes, block);
  CFRunLoopWakeUp(CFRunLoopGetMain());
}

static NSWindow *mainWindow(void) {
  for (NSWindow *window in NSApp.windows) if ([window.contentView isKindOfClass:WKWebView.class]) return window;
  return nil;
}

static void collect(NSView *view, Class kind, NSMutableArray *found) {
  if ([view isKindOfClass:kind]) [found addObject:view];
  for (NSView *child in view.subviews) collect(child, kind, found);
}

static NSDictionary *state(void) {
  NSWindow *window = mainWindow(), *question = NSApp.modalWindow;
  NSMutableDictionary *value = [@{@"ready": @(window != nil), @"visible": @(window.visible)} mutableCopy];
  if (question) {
    NSMutableArray<NSTextField *> *texts = [NSMutableArray array];
    NSMutableArray<NSButton *> *buttons = [NSMutableArray array];
    collect(question.contentView, NSTextField.class, texts);
    collect(question.contentView, NSButton.class, buttons);
    value[@"question"] = @{@"text": [[texts valueForKey:@"stringValue"] componentsJoinedByString:@"\n"], @"buttons": [buttons valueForKey:@"title"]};
  }
  return value;
}

static NSMenuItem *quitItem(NSMenu *menu) {
  for (NSMenuItem *item in menu.itemArray) {
    if (item.action == @selector(terminate:)) return item;
    NSMenuItem *inside = item.submenu ? quitItem(item.submenu) : nil;
    if (inside) return inside;
  }
  return nil;
}

static void perform(NSDictionary *request) {
  NSNumber *serial = request[@"id"];
  NSString *action = request[@"action"];
  if ([action isEqual:@"state"]) { answer(serial, state()); return; }
  if ([action isEqual:@"script"]) {
    WKWebView *page = (WKWebView *)mainWindow().contentView;
    if (!page) { answer(serial, @{@"error": @"no window"}); return; }
    [page evaluateJavaScript:request[@"source"] completionHandler:^(id value, NSError *error) {
      if (error) answer(serial, @{@"error": [NSString stringWithFormat:@"%@ %@", error.localizedDescription, error.userInfo[@"WKJavaScriptExceptionMessage"] ?: @""]});
      else answer(serial, @{@"value": [value isKindOfClass:NSString.class] ? value : NSNull.null});
    }];
    return;
  }
  if ([action isEqual:@"notifications"]) {
    [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
      answer(serial, @{@"allowed": @(settings.authorizationStatus == UNAuthorizationStatusAuthorized)});
    }];
    return;
  }
  // The rest can end the app or wait for a question, so the answer goes first.
  if ([action isEqual:@"close"]) {
    answer(serial, @{});
    [mainWindow() performClose:nil];
  } else if ([action isEqual:@"reopen"]) {
    answer(serial, @{});
    // What a click on the Dock icon sends.
    NSAppleEventDescriptor *event = [NSAppleEventDescriptor appleEventWithEventClass:kCoreEventClass eventID:kAEReopenApplication
      targetDescriptor:NSAppleEventDescriptor.currentProcessDescriptor returnID:kAutoGenerateReturnID transactionID:kAnyTransactionID];
    [event sendEventWithOptions:NSAppleEventSendNoReply timeout:5 error:nil];
  } else if ([action isEqual:@"quit"]) {
    // The menu item behind Command-Q.
    NSMenuItem *item = quitItem(NSApp.mainMenu);
    if (!item) { answer(serial, @{@"error": @"no quit menu item"}); return; }
    answer(serial, @{});
    [item.menu performActionForItemAtIndex:[item.menu indexOfItem:item]];
  } else if ([action isEqual:@"press"]) {
    NSMutableArray<NSButton *> *buttons = [NSMutableArray array];
    collect(NSApp.modalWindow.contentView, NSButton.class, buttons);
    for (NSButton *button in buttons) {
      if (![button.title isEqual:request[@"title"]]) continue;
      answer(serial, @{});
      [button performClick:nil];
      return;
    }
    answer(serial, @{@"error": @"no such button"});
  } else {
    answer(serial, @{@"error": @"unknown action"});
  }
}

static void listen(void) {
  FILE *channel = fdopen(dup(CHANNEL), "r");
  if (!channel) return;
  char *line = NULL;
  size_t size = 0;
  while (getline(&line, &size, channel) > 0) {
    @autoreleasepool {
      NSDictionary *request = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:line length:strlen(line)] options:0 error:nil];
      if ([request isKindOfClass:NSDictionary.class]) onMain(^{ perform(request); });
    }
  }
  // The check is gone. Melo stops its server on this signal and ends.
  kill(getpid(), SIGTERM);
}

__attribute__((constructor)) static void begin(void) {
  // Nothing that Melo starts may load this library.
  unsetenv("DYLD_INSERT_LIBRARIES");
  fcntl(CHANNEL, F_SETFD, FD_CLOEXEC);
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ listen(); });
}
