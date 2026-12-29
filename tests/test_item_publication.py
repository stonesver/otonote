import unittest


class ItemPublicationTests(unittest.TestCase):
    def test_server_reward_cards_belong_to_the_event_review_group(self):
        from tools.publication_items import item_directory
        event = {'id': 1, 'globalAchievements': [{'rewards': [{'resourceType': 3, 'resourceId': 7}]}]}
        items = item_directory({'supportCards': [{'id': 'support-card-7'}]}, {'events': {'records': [event]}}, {})
        self.assertEqual(items['support-card-7']['events'], ['event-1'])

    def test_configured_time_and_story_conditions_remain_distinct(self):
        from tools.publication_items import item_directory
        catalog = {'supportCards': [{'id':'support-card-7', 'startAt':'2030-04-05 15:00:00'}]}
        event = {'id':1, 'schedule':{'startAt':'2030/04/06 14:00:00','timeZone':'Asia/Tokyo'},
                 'story':{'episodes':[{'id':9, 'requiredPoints':500}]}}
        library = {'entries':[{'id':'story-entry-friendship-2','friendshipLevel':4}]}
        items = item_directory(catalog, {'events':{'records':[event]}}, library)
        self.assertEqual(items['support-card-7']['opening'], {'startAt':'2030-04-05 15:00:00'})
        self.assertEqual(items['event-1']['opening'], event['schedule'])
        self.assertEqual(items['story-entry-main-9']['opening'], {'eventPoints':{'event-1':500}})
        self.assertEqual(items['story-entry-friendship-2']['opening'], {'friendshipLevel':4})
