#include <stdio.h>
#import <Foundation/Foundation.h>
#import <Vision/Vision.h>

// Text actually on the simulator screen. Only the demo driver sees these strings.
int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 2) return 1;
        NSURL *file = [NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[1]]];
        VNImageRequestHandler *image = [[VNImageRequestHandler alloc] initWithURL:file options:@{}];
        VNRecognizeTextRequest *read = [[VNRecognizeTextRequest alloc] init];
        read.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
        read.usesLanguageCorrection = NO;
        if (![image performRequests:@[read] error:NULL]) return 2;
        for (VNRecognizedTextObservation *row in read.results) {
            VNRecognizedText *first = [row topCandidates:1].firstObject;
            if (first) puts(first.string.UTF8String);
        }
    }
    return 0;
}
