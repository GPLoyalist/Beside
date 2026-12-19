#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <AppKit/AppKit.h>
#include <CommonCrypto/CommonDigest.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <poll.h>
#include <fcntl.h>
#include <unistd.h>
#include <limits.h>

static NSString *const Service = @"dev.beside.auth.v1";
static const NSUInteger MaxBytes = 1048576;
static int lockFD = -1, directoryFD = -1;
static pid_t ownerPID = 0;
static NSString *account = nil, *lockName = nil, *directoryPath = nil;
static dev_t lockDevice;
static ino_t lockInode;
static dev_t directoryDevice;
static ino_t directoryInode;

static void reply(NSNumber *identifier, BOOL ok, id value, NSString *code) {
    NSDictionary *response = ok ? @{ @"id":identifier, @"ok":@YES, @"value":value ?: [NSNull null] }
                                : @{ @"id":identifier, @"ok":@NO, @"code":code ?: @"VAULT_UNAVAILABLE" };
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:response options:0 error:NULL];
    if (!bytes || bytes.length > MaxBytes) _exit(74);
    const uint8_t *p = bytes.bytes;
    NSUInteger remaining = bytes.length;
    while (remaining) { ssize_t n = write(STDOUT_FILENO, p, remaining); if (n <= 0) _exit(74); p += n; remaining -= n; }
    if (write(STDOUT_FILENO, "\n", 1) != 1) _exit(74);
}
static NSString *statusCode(OSStatus status) {
    if (status == errSecInteractionNotAllowed || status == errSecNotAvailable) return @"VAULT_LOCKED";
    if (status == errSecAuthFailed || status == errSecUserCanceled) return @"VAULT_DENIED";
    return @"VAULT_UNAVAILABLE";
}
static BOOL ownerAlive(void) {
    struct stat st, directoryStat;
    return ownerPID > 1 && getppid() == ownerPID && lockFD >= 0 &&
        lstat(directoryPath.fileSystemRepresentation, &directoryStat) == 0 && S_ISDIR(directoryStat.st_mode) &&
        directoryStat.st_dev == directoryDevice && directoryStat.st_ino == directoryInode &&
        fstatat(directoryFD, lockName.fileSystemRepresentation, &st, AT_SYMLINK_NOFOLLOW) == 0 &&
        st.st_dev == lockDevice && st.st_ino == lockInode && st.st_nlink == 1;
}
static BOOL acquire(NSDictionary *request, NSString **error) {
    NSString *path = request[@"lockPath"];
    NSNumber *pid = request[@"parentPid"];
    if (![path isKindOfClass:NSString.class] || !path.isAbsolutePath || path.length > 4096 ||
        ![pid isKindOfClass:NSNumber.class] || pid.intValue <= 1 || pid.intValue != getppid() ||
        [path rangeOfCharacterFromSet:[NSCharacterSet characterSetWithRange:NSMakeRange(0, 1)]].location != NSNotFound) {
        *error = @"VAULT_INVALID_REQUEST"; return NO;
    }
    // NSString standardization can drop /private only after the file exists.
    // Validate the leaf lexically and the parent with realpath on every open.
    NSString *directory = path.stringByDeletingLastPathComponent;
    NSString *leaf = path.lastPathComponent;
    if (!leaf.length || [leaf isEqualToString:@"."] || [leaf isEqualToString:@".."] ||
        ![path isEqualToString:[directory stringByAppendingPathComponent:leaf]]) {
        *error = @"VAULT_INVALID_REQUEST"; return NO;
    }
    char resolved[PATH_MAX];
    if (!realpath(directory.fileSystemRepresentation, resolved) || ![directory isEqualToString:[NSString stringWithUTF8String:resolved]]) { *error = @"VAULT_INVALID_REQUEST"; return NO; }
    directoryFD = open(directory.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat dst, st;
    if (directoryFD < 0 || fstat(directoryFD, &dst) || dst.st_uid != getuid() || (dst.st_mode & 0077)) { *error = @"VAULT_INVALID_REQUEST"; return NO; }
    directoryPath = directory; directoryDevice = dst.st_dev; directoryInode = dst.st_ino;
    lockName = leaf;
    lockFD = openat(directoryFD, lockName.fileSystemRepresentation, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (lockFD < 0 || fstat(lockFD, &st) || !S_ISREG(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 0077) || st.st_nlink != 1) { *error = @"VAULT_INVALID_REQUEST"; return NO; }
    if (flock(lockFD, LOCK_EX | LOCK_NB)) { *error = @"VAULT_BUSY"; return NO; }
    ownerPID = pid.intValue; lockDevice = st.st_dev; lockInode = st.st_ino;
    // Lock and Keychain identity use exactly the same canonical path and UID.
    NSData *identity = [[NSString stringWithFormat:@"%u\n%@", getuid(), path] dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char hash[CC_SHA256_DIGEST_LENGTH]; CC_SHA256(identity.bytes, (CC_LONG)identity.length, hash);
    hash[6] = (hash[6] & 0x0f) | 0x80; hash[8] = (hash[8] & 0x3f) | 0x80;
    account = [[[NSUUID alloc] initWithUUIDBytes:hash] UUIDString].lowercaseString;
    return YES;
}
static NSMutableDictionary *query(void) {
    return [@{ (__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,
               (__bridge id)kSecAttrService:Service, (__bridge id)kSecAttrAccount:account,
               (__bridge id)kSecAttrSynchronizable:@NO,
               (__bridge id)kSecUseAuthenticationUI:(__bridge id)kSecUseAuthenticationUIFail } mutableCopy];
}
static BOOL authorizationURL(NSString *value) {
    if (![value isKindOfClass:NSString.class] || value.length > 65536 ||
        ![value hasPrefix:@"https://auth.openai.com/api/accounts/authorize"] ||
        [value rangeOfCharacterFromSet:[NSCharacterSet controlCharacterSet]].location != NSNotFound ||
        [value rangeOfCharacterFromSet:[NSCharacterSet whitespaceCharacterSet]].location != NSNotFound ||
        [value containsString:@"\\"] || [value containsString:@"#"]) return NO;
    NSURLComponents *c = [NSURLComponents componentsWithString:value];
    return c && [c.scheme isEqualToString:@"https"] && [c.host isEqualToString:@"auth.openai.com"] &&
        [c.percentEncodedPath isEqualToString:@"/api/accounts/authorize"] && !c.user && !c.password && !c.port && !c.fragment;
}
static BOOL handle(NSDictionary *request) {
    NSNumber *identifier = request[@"id"];
    NSString *op = request[@"op"];
    if (![identifier isKindOfClass:NSNumber.class] || ![op isKindOfClass:NSString.class]) return NO;
    if (!account) {
        NSString *error = nil;
        if (![op isEqualToString:@"init"] || !acquire(request, &error)) { reply(identifier, NO, nil, error); return NO; }
        reply(identifier, YES, @{ @"accountId":account }, nil); return YES;
    }
    if (!ownerAlive()) { reply(identifier, NO, nil, @"VAULT_OWNER_LOST"); return NO; }
    // No service/account override, item listing, filesystem or shell operations.
    if (request[@"account"] || request[@"service"] || request[@"itemId"]) { reply(identifier, NO, nil, @"VAULT_INVALID_REQUEST"); return YES; }
    if ([op isEqualToString:@"close"]) { reply(identifier, YES, nil, nil); return NO; }
    if ([op isEqualToString:@"openAuthorization"]) {
        NSString *url = request[@"url"];
        if (!authorizationURL(url)) reply(identifier, NO, nil, @"VAULT_INVALID_REQUEST");
        else reply(identifier, [[NSWorkspace sharedWorkspace] openURL:[NSURL URLWithString:url]], nil, @"VAULT_UNAVAILABLE");
        return YES;
    }
    NSMutableDictionary *q = query();
    if ([op isEqualToString:@"load"]) {
        q[(__bridge id)kSecReturnData] = @YES; q[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
        CFTypeRef result = NULL; OSStatus s = SecItemCopyMatching((__bridge CFDictionaryRef)q, &result);
        if (s == errSecItemNotFound) reply(identifier, YES, nil, nil);
        else if (s != errSecSuccess) reply(identifier, NO, nil, statusCode(s));
        else {
            NSData *bytes = CFBridgingRelease(result);
            id value = bytes.length <= MaxBytes ? [NSJSONSerialization JSONObjectWithData:bytes options:0 error:NULL] : nil;
            if (![value isKindOfClass:NSDictionary.class]) reply(identifier, NO, nil, @"VAULT_UNAVAILABLE");
            else reply(identifier, YES, value, nil);
        }
    } else if ([op isEqualToString:@"replace"]) {
        id record = request[@"record"];
        NSData *bytes = [record isKindOfClass:NSDictionary.class] ? [NSJSONSerialization dataWithJSONObject:record options:0 error:NULL] : nil;
        if (!bytes || bytes.length > MaxBytes) { reply(identifier, NO, nil, @"VAULT_INVALID_REQUEST"); return YES; }
        OSStatus s = SecItemUpdate((__bridge CFDictionaryRef)q, (__bridge CFDictionaryRef)@{ (__bridge id)kSecValueData:bytes });
        if (s == errSecItemNotFound) {
            q[(__bridge id)kSecValueData] = bytes; q[(__bridge id)kSecAttrLabel] = @"Beside authentication";
            q[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly;
            s = SecItemAdd((__bridge CFDictionaryRef)q, NULL);
        }
        reply(identifier, s == errSecSuccess, nil, statusCode(s));
    } else if ([op isEqualToString:@"delete"]) {
        OSStatus s = SecItemDelete((__bridge CFDictionaryRef)q);
        reply(identifier, s == errSecSuccess || s == errSecItemNotFound, nil, statusCode(s));
    } else reply(identifier, NO, nil, @"VAULT_INVALID_REQUEST");
    return YES;
}
int main(int argc, const char *argv[]) {
    (void)argv;
    if (argc != 1) return 64;
    @autoreleasepool {
        // Process-local UI suppression: never automatically approve or display a Keychain prompt.
        SecKeychainSetUserInteractionAllowed(false);
        NSMutableData *pending = [NSMutableData data]; uint8_t buffer[8192];
        while (YES) {
            if (ownerPID && !ownerAlive()) break;
            struct pollfd fd = { .fd = STDIN_FILENO, .events = POLLIN | POLLHUP };
            int status = poll(&fd, 1, 200);
            if (status < 0) break; if (status == 0) continue;
            ssize_t n = read(STDIN_FILENO, buffer, sizeof(buffer)); if (n <= 0) break;
            [pending appendBytes:buffer length:(NSUInteger)n]; if (pending.length > MaxBytes) break;
            while (YES) {
                const uint8_t *bytes = pending.bytes; NSUInteger end = 0;
                while (end < pending.length && bytes[end] != '\n') end++;
                if (end == pending.length) break;
                NSData *line = [pending subdataWithRange:NSMakeRange(0, end)];
                [pending replaceBytesInRange:NSMakeRange(0, end + 1) withBytes:NULL length:0];
                @try {
                    id request = [NSJSONSerialization JSONObjectWithData:line options:0 error:NULL];
                    if (![request isKindOfClass:NSDictionary.class] || !handle(request)) return 0;
                } @catch (NSException *exception) { (void)exception; return 74; }
            }
        }
    }
    return 0; // OS releases flock on every exit, including parent death and SIGKILL.
}
